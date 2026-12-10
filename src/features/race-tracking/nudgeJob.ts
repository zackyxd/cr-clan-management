import { Client, TextChannel } from 'discord.js';
import { pool } from '../../db.js';
import logger from '../../logger.js';
import { isDev } from '../../utils/env.js';
import { getNextDayRelativeTimestamp } from './timeUtils.js';
import { NudgeSchedule } from './nudgeSchedule.js';
import { sendNudge, type NudgeClan } from './nudgeSend.js';
import type { JobContext, RetryAttemptResult } from '../../infrastructure/scheduler/scheduleJob.js';

interface ScheduledNudge extends NudgeClan {
  race_id: number;
  staff_channel_id: string;
  nudge_method: 'disabled' | 'interval' | 'hours_before_end';
  current_day: number;
  current_week: number;
  race_state: string;
  end_time: Date;
}

/** Backoff for an automatic nudge whose send hit a CR API outage. */
const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 240_000];

/** Any nudge within this window suppresses an automatic one (prevents nudging right after a manual nudge). */
const DEDUPE_WINDOW_MINUTES = isDev ? 1 : 60;

/**
 * Nudge job tick (run every minute, UTC): send each clan's automatic nudge when its nudge schedule
 * comes due.
 * - Only during war days and colosseum
 * - Skipped (staff told) if any nudge went out within the dedupe window
 * - On a CR API outage, retried in the background with backoff; staff told on give-up
 */
export async function runNudgeTick(client: Client, ctx: JobContext, now = new Date()): Promise<void> {
  // Query clans with nudge settings enabled
  // Use DISTINCT ON per GUILD+CLAN since different guilds have different nudge settings for same clan
  // Get only the LATEST race per guild+clan (most recently created)
  const result = await pool.query<ScheduledNudge>(
    `
        SELECT DISTINCT ON (c.guild_id, c.clantag)
          rr.race_id,
          c.clantag,
          c.guild_id,
          c.clan_name,
          c.staff_channel_id,
          c.race_nudge_channel_id,
          c.nudge_method,
          c.race_nudge_start_hour,
          c.race_nudge_start_minute,
          c.race_nudge_interval_hours,
          c.race_nudge_hours_before_array,
          c.race_custom_nudge_message,
          rr.current_day,
          rr.current_week,
          rr.race_state,
          rr.end_time
        FROM river_races rr
        JOIN clans c ON c.clantag = rr.clantag
        WHERE c.nudge_method IN ('interval', 'hours_before_end')
          AND c.race_nudge_channel_id IS NOT NULL
          AND (
            (c.nudge_method = 'interval' AND c.race_nudge_start_hour IS NOT NULL AND c.race_nudge_start_minute IS NOT NULL)
            OR (c.nudge_method = 'hours_before_end' AND c.race_nudge_hours_before_array IS NOT NULL)
          )
        ORDER BY c.guild_id, c.clantag, rr.created_at DESC
        `,
  );

  for (const clan of result.rows) {
    await processNudgeForClan(client, ctx, clan, now);
  }
}

async function processNudgeForClan(client: Client, ctx: JobContext, clan: ScheduledNudge, now: Date) {
  try {
    // Verify we're in war day or colosseum (not training day)
    if (clan.race_state !== 'warDay' && clan.race_state !== 'colosseum') {
      return;
    }

    const schedule = NudgeSchedule.fromClanSettings(clan);
    if (!schedule) return;

    const nudgeNumber = schedule.matches(now);
    if (nudgeNumber === null) return; // Not time for a nudge

    const matchingTime = schedule.times[nudgeNumber - 1];
    const scheduledAt = schedule.occurrenceOf(nudgeNumber, now);
    let timeString = `${String(matchingTime.hour).padStart(2, '0')}:${String(matchingTime.minute).padStart(2, '0')}:00`;
    if (matchingTime.hoursBefore !== undefined) {
      timeString += ` (${matchingTime.hoursBefore}h before war end)`;
    }

    const lastSent = await findRecentNudge(clan);
    if (lastSent) {
      logger.info(
        `⏭️  Skipping automatic nudge for ${clan.clan_name} at ${timeString} UTC - nudge already sent at ${lastSent} (within ${DEDUPE_WINDOW_MINUTES}min window)`,
      );
      await notifySkippedNudge(client, clan, lastSent, scheduledAt, 'recent');
      return;
    }

    await ctx.retryWithBackoff({
      label: `nudge for ${clan.clan_name} at ${timeString}`,
      delaysMs: RETRY_DELAYS_MS,
      attempt: async (n) => {
        if (n > 0) {
          // A nudge (e.g. a manual /nudge) may have gone out while we were waiting.
          const sentMeanwhile = await findRecentNudge(clan);
          if (sentMeanwhile) {
            logger.info(
              `⏭️  Dropping retry of ${clan.clan_name} nudge at ${timeString} - nudge already sent at ${sentMeanwhile}`,
            );
            return 'done';
          }
        }
        return attemptAutomaticNudge(client, clan, timeString, nudgeNumber, n);
      },
      onGiveUp: () => notifyFailedNudge(client, clan, timeString),
    });
  } catch (error) {
    logger.error(`Error processing nudge for clan ${clan.clantag}:`, error);
  }
}

/** Time of the most recent nudge (manual or automatic) for this clan's race day within the dedupe window. */
async function findRecentNudge(clan: ScheduledNudge): Promise<Date | null> {
  const res = await pool.query<{ nudge_time: Date }>(
    `
      SELECT nudge_time FROM race_nudges
      WHERE race_id = $1
        AND clantag = $2
        AND race_day = $3
        AND nudge_time >= NOW() - INTERVAL '${DEDUPE_WINDOW_MINUTES} minutes'
      ORDER BY nudge_time DESC
      LIMIT 1
      `,
    [clan.race_id, clan.clantag, clan.current_day],
  );
  return res.rows[0]?.nudge_time ?? null;
}

/**
 * One send of an automatic nudge. 'retry' on a CR API outage: scheduled nudges only match their exact
 * minute, so a brief outage would otherwise drop the nudge.
 */
async function attemptAutomaticNudge(
  client: Client,
  clan: ScheduledNudge,
  timeString: string,
  nudgeNumber: number,
  attempt: number,
): Promise<RetryAttemptResult> {
  const result = await sendNudge(client, clan, {
    kind: 'automatic',
    index: nudgeNumber,
  });
  const retryNote = attempt > 0 ? ` (retry ${attempt})` : '';

  switch (result.kind) {
    case 'sent':
    case 'allDone':
      logger.info(`✅ Nudge sent for ${clan.clan_name} at ${timeString}${retryNote}`);
      return 'done';
    case 'trainingDay':
    case 'pastFinishLine':
      return 'done'; // expected: no nudge today
    case 'channelMissing':
      logger.warn(`Nudge channel ${result.channelId} for ${clan.clan_name} not found or not a text channel`);
      return 'done';
    case 'apiUnavailable':
      logger.warn(`⚠️ CR API unavailable for ${clan.clan_name} nudge at ${timeString}${retryNote}`);
      return 'retry';
  }
}

/**
 * Notify staff channel that an automatic nudge couldn't be sent because the CR API was down
 */
async function notifyFailedNudge(client: Client, clan: ScheduledNudge, scheduledTime: string) {
  try {
    const channel = await client.channels.fetch(clan.staff_channel_id).catch(() => null);
    if (!channel?.isTextBased() || !(channel instanceof TextChannel)) {
      return;
    }

    await channel.send({
      content: `⚠️ **Scheduled nudge failed** for ${clan.clan_name} (${scheduledTime} UTC)\n-# The Clash Royale API was unavailable. Use \`/nudge\` to send one manually.`,
    });
  } catch (error) {
    logger.error(`Error sending failed nudge notification for clan ${clan.clantag}:`, error);
  }
}

/**
 * Notify staff/log channel that automatic nudge was skipped
 */
async function notifySkippedNudge(
  client: Client,
  clan: ScheduledNudge,
  lastNudgeTime: Date,
  scheduledAt: Date,
  reason: 'disabled' | 'recent' = 'recent',
) {
  try {
    // Try to fetch the staff channel to send notification there
    const channel = await client.channels.fetch(clan.staff_channel_id).catch(() => {
      logger.warn('Staff channel not found for skip notification');
      return null;
    });
    if (!channel?.isTextBased() || !(channel instanceof TextChannel)) {
      return; // Silently skip if channel not found
    }

    // Convert last nudge time to Unix timestamp for Discord
    const lastSentUnix = Math.floor(new Date(lastNudgeTime).getTime() / 1000);

    const scheduledUnix = Math.floor(scheduledAt.getTime() / 1000);

    let description: string;
    if (reason === 'disabled') {
      description = `ℹ️ **Scheduled nudge skipped** for ${clan.clan_name} at <t:${scheduledUnix}:f>\n-# Nudges are currently disabled for this clan`;
    } else {
      description = `ℹ️ **Scheduled nudge skipped** for ${clan.clan_name} at <t:${scheduledUnix}:f>\n-# A nudge was already sent at <t:${lastSentUnix}:t> (within 1 hour)`;
    }

    if (clan.end_time !== null) {
      description += `\nWar ends ~${getNextDayRelativeTimestamp(clan.end_time)}`;
    }
    await channel.send({
      content: description,
    });

    logger.info(`Sent skip notification for ${clan.clan_name} to channel ${clan.staff_channel_id}`);
  } catch (error) {
    logger.error(`Error sending skip notification for clan ${clan.clantag}:`, error);
  }
}
