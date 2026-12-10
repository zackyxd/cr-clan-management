import { Client, TextChannel, MessageFlags, EmbedBuilder } from 'discord.js';
import { pool } from '../../db.js';
import logger from '../../logger.js';
import { getRaceAttacks, initializeOrUpdateRace, periodTypeMap } from './service.js';
import { trackNudge, getNudgeMessage, buildNudgeComponents } from './nudgeHelper.js';
import { isDev } from '../../utils/env.js';
import { getNextDayRelativeTimestamp } from './timeUtils.js';
import { NudgeSchedule, type NudgePosition } from './nudgeSchedule.js';
import cron from 'node-cron';
import { EmbedColor } from '../../types/EmbedUtil.js';

interface ScheduledNudge {
  race_id: number;
  clantag: string;
  guild_id: string;
  clan_name: string;
  staff_channel_id: string;
  race_nudge_channel_id: string;
  nudge_method: 'disabled' | 'interval' | 'hours_before_end';
  race_nudge_start_hour: number | null; // 0-23 (UTC)
  race_nudge_start_minute: number | null; // 0-59 (UTC)
  race_nudge_interval_hours: number | null;
  race_nudge_hours_before_array: number[] | null;
  race_custom_nudge_message: string | null;
  current_day: number;
  current_week: number;
  race_state: string;
  end_time: Date;
}

/**
 *
 * Race Tracking Scheduler
 * Handles automatic nudge sending at scheduled times.
 *
 */

export class NudgeTrackingScheduler {
  private task: cron.ScheduledTask | null = null;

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

      // logger.info(`⏰ Scheduled nudge time ${timeString} UTC matched for ${clan.clan_name} - Checking dedupe...`);

      // Check if we already sent ANY nudge recently (prevents automatic nudges after manual ones)
      // Window is 60 minutes to avoid over-nudging
      let DEDUPE_WINDOW_MINUTES: number;
      if (isDev) {
        DEDUPE_WINDOW_MINUTES = 1;
      } else {
        DEDUPE_WINDOW_MINUTES = 60;
      }
      const existingNudge = await pool.query<{ nudge_time: Date; nudge_type: string }>(
        `
        SELECT nudge_time, nudge_type FROM race_nudges
        WHERE race_id = $1
          AND clantag = $2
          AND race_day = $3
          AND nudge_time >= NOW() - INTERVAL '${DEDUPE_WINDOW_MINUTES} minutes'
        ORDER BY nudge_time DESC
        LIMIT 1
        `,
        [clan.race_id, clan.clantag, clan.current_day],
      );

      if (existingNudge.rows.length > 0) {
        const lastNudge = existingNudge.rows[0];
        const lastSent = lastNudge.nudge_time;

        logger.info(
          `⏭️  Skipping automatic nudge for ${clan.clan_name} at ${timeString} UTC - nudge already sent at ${lastSent} (within ${DEDUPE_WINDOW_MINUTES}min window)`,
        );

        // Notify staff channel if we're skipping due to recent manual nudge
        await this.notifySkippedNudge(clan, lastSent, scheduledAt, 'recent');

        return;
      }

      // Send the nudge!
      await this.sendNudgeWithRetry(clan, nudgeNumber, timeString);
    } catch (error: any) {
      // Expected errors - silently skip
      if (error?.name === 'training_day' || error?.name === 'past_finish_line') {
        return;
      }

      // Log unexpected errors with full details
      logger.error(`Error processing nudge for clan ${clan.clantag}:`, {
        message: error?.message || 'Unknown error',
        name: error?.name,
        stack: error?.stack,
        fullError: error,
      });
    }
  }

  /**
   * Send an automatic nudge, retrying in the background if the CR API is down.
   * Scheduled nudges only match on their exact minute, so without this a brief
   * API outage (500/525 from the proxy) drops the nudge entirely.
   */
  private async sendNudgeWithRetry(
    clan: ScheduledNudge,
    nudgeNumber: number,
    timeString: string,
    attempt: number = 0,
  ): Promise<void> {
    const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 240_000];

    try {
      await NudgeTrackingScheduler.sendNudge(this.client, clan, false, nudgeNumber);
      logger.info(`✅ Nudge sent for ${clan.clan_name} at ${timeString}${attempt > 0 ? ` (retry ${attempt})` : ''}`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } catch (error: any) {
      if (error?.name !== 'api_error') {
        throw error;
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

      // Don't await - other clans in this tick shouldn't wait on this retry
      setTimeout(() => {
        this.sendNudgeWithRetry(clan, nudgeNumber, timeString, attempt + 1).catch((retryError) => {
          if (retryError?.name === 'training_day' || retryError?.name === 'past_finish_line') return;
          logger.error(`Error retrying nudge for clan ${clan.clantag}:`, retryError);
        });
      }, delay);
    }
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

  /**
   * Send a nudge for a clan. Shared by scheduler and manual /nudge command.
   * @param client Discord client
   * @param clan Clan data including race info and nudge settings
   * @param isManual Whether this is a manual nudge (true) or automatic (false)
   * @param nudgeNumber 1-based position in the clan's nudge schedule; defaults to the schedule's current index
   * @param senderId Optional Discord user ID who triggered manual nudge
   */
  static async sendNudge(
    client: Client,
    clan: ScheduledNudge,
    isManual: boolean = false,
    nudgeNumber?: number,
    senderId?: string,
  ): Promise<void> {
    try {
      const schedule = NudgeSchedule.fromClanSettings(clan);
      const nudge: NudgePosition | undefined = schedule
        ? { schedule, number: nudgeNumber ?? schedule.indexAt(new Date()) }
        : undefined;

      // Fetch channel
      const channel = await client.channels.fetch(clan.race_nudge_channel_id);
      if (!channel?.isTextBased() || !(channel instanceof TextChannel)) {
        logger.warn(`Nudge channel ${clan.race_nudge_channel_id} not found or not text-based`);
        return;
      }

      // Fetch guild
      const guild = await client.guilds.fetch(clan.guild_id);
      if (!guild) {
        logger.warn(`Guild ${clan.guild_id} not found`);
        return;
      }

      // Update race data from API before sending nudge.
      // Done before deleting the previous nudge so an API outage doesn't leave the channel with no nudge at all.
      const updateResult = await initializeOrUpdateRace(clan.clantag);
      if (!updateResult) {
        throw {
          name: 'api_error',
          embed: new EmbedBuilder()
            .setDescription('🚧 *The Clash Royale API is having issues right now. Please try again in a few minutes.*')
            .setColor('Orange'),
        };
      }

      // Delete previous automatic nudge message if this is an automatic nudge
      if (!isManual) {
        try {
          const previousNudge = await pool.query<{ message_id: string }>(
            `
            SELECT message_id FROM race_nudges
            WHERE clantag = $1
              AND nudge_type = 'automatic'
              AND message_id IS NOT NULL
            ORDER BY nudge_time DESC
            LIMIT 1
            `,
            [clan.clantag],
          );

          if (previousNudge.rows.length > 0) {
            const messageId = previousNudge.rows[0].message_id;
            try {
              // Try to fetch and delete the message
              const oldMessage = await channel.messages.fetch(messageId);
              await oldMessage.delete();
            } catch (deleteError) {
              // Message might already be deleted or not found - that's okay
              // Discord API error code 10008 = Unknown Message
              if (
                typeof deleteError === 'object' &&
                deleteError !== null &&
                'code' in deleteError &&
                deleteError.code !== 10008
              ) {
                const message = 'message' in deleteError ? String(deleteError.message) : 'Unknown error';
                logger.warn(`Could not delete previous nudge message ${messageId}: ${message}`);
              }
            }
          }
        } catch (error) {
          logger.error('Error checking/deleting previous nudge:', error);
        }
      }

      const raceData = updateResult.raceData;
      const seasonId = updateResult.seasonId;
      const raceId = updateResult.raceId;
      const currentWeek = updateResult.warWeek;
      const currentDay = updateResult.warDay;

      // Check if it's training day after getting fresh race data
      // TODO check to make sure commented
      if (periodTypeMap[raceData.periodType] === 'Training') {
        throw {
          name: 'training_day',
          embed: new EmbedBuilder().setDescription('Today is a training day. No Nudges').setColor(EmbedColor.FAIL),
        };
      }

      // Check if boat is completed (10k+ fame in War Day only)
      // Note: In Colosseum, fame is cumulative and will always be >10k
      if (raceData.clan.fame >= 10000 && periodTypeMap[raceData.periodType] === 'War Day') {
        throw {
          name: 'past_finish_line',
          embed: new EmbedBuilder()
            .setDescription('This clan has already completed the boat (10k+ fame). No Nudges')
            .setColor(EmbedColor.FAIL),
        };
      }

      // Use existing getRaceAttacks service that handles all the logic
      const attacksData = await getRaceAttacks(guild.id, raceId, raceData, seasonId, currentWeek);

      if (!attacksData || attacksData.participants.length === 0) {
        logger.info(`No players to nudge for ${clan.clan_name}`);
        const completionMessage = `✅ All players have completed their attacks for ${clan.clan_name}!`;
        const message = await channel.send({
          content: completionMessage,
        });

        // Track as a nudge with no participants
        await trackNudge(
          clan.guild_id,
          raceId,
          clan.clantag,
          currentWeek,
          currentDay,
          isManual ? 'manual' : 'automatic',
          completionMessage,
          [], // Empty participants array
          message.id,
        );
        return;
      }

      // Get the nudge message with placeholders replaced
      let nudgeMessage = await getNudgeMessage(
        guild.id,
        clan.clantag,
        clan.clan_name,
        currentDay,
        clan.race_custom_nudge_message,
      );

      // Add sender info
      const sender = senderId || client.user?.id;
      nudgeMessage += ` (Sent by <@${sender}>)`;

      // Build nudge components using shared helper
      const nudgeComponents = await buildNudgeComponents(
        guild,
        attacksData,
        nudgeMessage,
        clan.race_nudge_channel_id,
        nudge,
        updateResult.endTime ?? undefined,
      );

      // TODO check what no nudge components actually does
      if (!nudgeComponents) {
        logger.info(`All players completed attacks for ${clan.clan_name}`);
        const completionMessage = `✅ All players have completed their attacks for ${clan.clan_name}!`;
        const message = await channel.send({
          content: completionMessage,
        });

        // Track as a nudge with no participants
        await trackNudge(
          clan.guild_id,
          raceId,
          clan.clantag,
          currentWeek,
          currentDay,
          isManual ? 'manual' : 'automatic',
          completionMessage,
          [], // Empty participants array
          message.id,
        );
        return;
      }

      // Send nudge with Components v2
      const message = await channel.send({
        flags: MessageFlags.IsComponentsV2,
        components: nudgeComponents.components,
      });

      // Track nudge using existing helper
      await trackNudge(
        clan.guild_id,
        raceId,
        clan.clantag,
        currentWeek,
        currentDay,
        isManual ? 'manual' : 'automatic',
        nudgeMessage,
        nudgeComponents.enrichedParticipants,
        message.id,
      );

      // Nudge sent successfully
    } catch (error: any) {
      // Re-throw training day errors so manual commands can handle them
      if (error?.name === 'training_day') {
        throw error;
      }
      if (error?.name === 'past_finish_line') {
        throw error;
      }
      // Re-throw API errors so the scheduler can retry and manual commands can report it
      if (error?.name === 'api_error') {
        throw error;
      }

      // Log all other errors
      logger.error(`Error sending nudge for clan ${clan.clantag}:`, error);
    }
  }
}
