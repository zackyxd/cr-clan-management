import { Client, TextChannel } from 'discord.js';
import { pool } from '../../db.js';
import logger from '../../logger.js';
import { isDev } from '../../utils/env.js';
import { getNextDayRelativeTimestamp } from './timeUtils.js';
import { NudgeSchedule } from './nudgeSchedule.js';
import { sendNudge, type NudgeClan } from './nudgeSend.js';
import cron from 'node-cron';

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
 *
 * Race Tracking Scheduler
 * Handles automatic nudge sending at scheduled times.
 *
 */

export class NudgeTrackingScheduler {
  private task: cron.ScheduledTask | null = null;
  private retryTimers = new Set<NodeJS.Timeout>();

  constructor(private client: Client) {
    logger.info('Nudge scheduler initialized');
  }

  start() {
    if (this.task) return;

    // Run every minute at :00 seconds (UTC)
    this.task = cron.schedule(
      '* * * * *',
      () => {
        this.checkScheduledTasks();
      },
      {
        timezone: 'Etc/UTC',
      },
    );

    const now = new Date();
    const nextRun = new Date(now);
    nextRun.setUTCMinutes(nextRun.getUTCMinutes() + 1);
    nextRun.setUTCSeconds(0);
    nextRun.setUTCMilliseconds(0);

    logger.info(
      `⏰ Nudge scheduler started - runs every 1 minute at :00 seconds UTC (next: ${String(nextRun.getUTCHours()).padStart(2, '0')}:${String(nextRun.getUTCMinutes()).padStart(2, '0')}:00)`,
    );
  }

  /**
   * Get current UTC time info for display to users
   */
  static getServerTimeInfo(): { time: string; date: string; unix: number } {
    const now = new Date();
    return {
      time: `${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}:${String(now.getUTCSeconds()).padStart(2, '0')}`, // HH:MM:SS UTC
      date: now.toISOString().split('T')[0], // YYYY-MM-DD
      unix: Math.floor(now.getTime() / 1000), // Unix timestamp
    };
  }

  stop() {
    if (this.task) {
      this.task.stop();
      this.task = null;
      logger.info('Stopped nudge scheduler');
    }
    for (const timer of this.retryTimers) clearTimeout(timer);
    this.retryTimers.clear();
  }

  private async checkScheduledTasks() {
    try {
      await this.checkPendingNudges();
    } catch (error) {
      logger.error('Error checking scheduled tasks:', error);
    }
  }

  /**
   * Check for nudges that should be sent now.
   * Logic:
   * - Only send during war days (race_state = 'warDay')
   * - Check if current time matches a scheduled nudge time
   * - Ensure we haven't already sent this nudge today
   */
  private async checkPendingNudges() {
    try {
      const now = new Date();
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
        await this.processNudgeForClan(clan, now);
      }
    } catch (error) {
      logger.error('Error checking pending nudges:', error);
    }
  }

  private async processNudgeForClan(clan: ScheduledNudge, now: Date) {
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

      const lastSent = await this.findRecentNudge(clan);
      if (lastSent) {
        logger.info(
          `⏭️  Skipping automatic nudge for ${clan.clan_name} at ${timeString} UTC - nudge already sent at ${lastSent} (within ${DEDUPE_WINDOW_MINUTES}min window)`,
        );
        await this.notifySkippedNudge(clan, lastSent, scheduledAt, 'recent');
        return;
      }

      await this.attemptAutomaticNudge(clan, nudgeNumber, timeString, 0);
    } catch (error) {
      logger.error(`Error processing nudge for clan ${clan.clantag}:`, error);
    }
  }

  /** Time of the most recent nudge (manual or automatic) for this clan's race day within the dedupe window. */
  private async findRecentNudge(clan: ScheduledNudge): Promise<Date | null> {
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
   * Send an automatic nudge. On a CR API outage, retry in the background with backoff:
   * scheduled nudges only match their exact minute, so a brief outage would otherwise drop the nudge.
   */
  private async attemptAutomaticNudge(
    clan: ScheduledNudge,
    nudgeNumber: number,
    timeString: string,
    attempt: number,
  ): Promise<void> {
    const result = await sendNudge(this.client, clan, { kind: 'automatic', index: nudgeNumber });
    const retryNote = attempt > 0 ? ` (retry ${attempt})` : '';

    switch (result.kind) {
      case 'sent':
      case 'allDone':
        logger.info(`✅ Nudge sent for ${clan.clan_name} at ${timeString}${retryNote}`);
        return;
      case 'trainingDay':
      case 'pastFinishLine':
        return; // expected: no nudge today
      case 'channelMissing':
        logger.warn(`Nudge channel ${result.channelId} for ${clan.clan_name} not found or not a text channel`);
        return;
      case 'apiUnavailable':
        break;
    }

    if (attempt >= RETRY_DELAYS_MS.length) {
      logger.error(`❌ Nudge for ${clan.clan_name} at ${timeString} failed after ${attempt} retries (CR API unavailable)`);
      await this.notifyFailedNudge(clan, timeString);
      return;
    }

    const delay = RETRY_DELAYS_MS[attempt];
    logger.warn(
      `⚠️ CR API unavailable for ${clan.clan_name} nudge at ${timeString}, retrying in ${delay / 1000}s (attempt ${attempt + 1}/${RETRY_DELAYS_MS.length})`,
    );

    // Not awaited: other clans in this tick shouldn't wait on this retry.
    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);
      this.retryAutomaticNudge(clan, nudgeNumber, timeString, attempt + 1).catch((error) =>
        logger.error(`Error retrying nudge for clan ${clan.clantag}:`, error),
      );
    }, delay);
    timer.unref();
    this.retryTimers.add(timer);
  }

  private async retryAutomaticNudge(
    clan: ScheduledNudge,
    nudgeNumber: number,
    timeString: string,
    attempt: number,
  ): Promise<void> {
    // A nudge (e.g. a manual /nudge) may have gone out while we were waiting.
    const lastSent = await this.findRecentNudge(clan);
    if (lastSent) {
      logger.info(`⏭️  Dropping retry of ${clan.clan_name} nudge at ${timeString} - nudge already sent at ${lastSent}`);
      return;
    }
    await this.attemptAutomaticNudge(clan, nudgeNumber, timeString, attempt);
  }

  /**
   * Notify staff channel that an automatic nudge couldn't be sent because the CR API was down
   */
  private async notifyFailedNudge(clan: ScheduledNudge, scheduledTime: string) {
    try {
      const channel = await this.client.channels.fetch(clan.staff_channel_id).catch(() => null);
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
  private async notifySkippedNudge(
    clan: ScheduledNudge,
    lastNudgeTime: Date,
    scheduledAt: Date,
    reason: 'disabled' | 'recent' = 'recent',
  ) {
    try {
      // Try to fetch the staff channel to send notification there
      const channel = await this.client.channels.fetch(clan.staff_channel_id).catch(() => {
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
}
