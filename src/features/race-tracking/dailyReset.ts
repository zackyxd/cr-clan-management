/**
 * Daily reset
 *
 * Resets user flags (is_attacking_late, is_replace_me, ...) at the war-day boundary (09:00 UTC),
 * so each war day starts clean.
 *
 * server_settings.last_daily_reset persists per guild across restarts: on startup,
 * catchUpMissedDailyResets() resets any guild whose last reset was >= 23.8 hours ago.
 */

import { pool } from '../../db.js';
import logger from '../../logger.js';

/** Cron for the daily reset job: the war-day boundary. */
export const DAILY_RESET_CRON = '0 9 * * *';

const RESET_THRESHOLD_MS = 23.8 * 60 * 60 * 1000;

/** Job tick: reset user flags in every guild. */
export async function resetAllGuildFlags(): Promise<void> {
  const guildsResult = await pool.query<{ guild_id: string }>(`SELECT guild_id FROM server_settings`);

  let totalReset = 0;
  for (const row of guildsResult.rows) {
    totalReset += await resetGuild(row.guild_id);
  }

  if (totalReset > 0) {
    logger.info(`[Daily Reset] Reset ${totalReset} user flag(s) across ${guildsResult.rows.length} guild(s)`);
  }
}

/** Run once at startup, before the job is scheduled: reset guilds whose last reset was missed. */
export async function catchUpMissedDailyResets(now = new Date()): Promise<void> {
  try {
    const guildsResult = await pool.query<{ guild_id: string; last_daily_reset: Date | null }>(
      `SELECT guild_id, last_daily_reset FROM server_settings`,
    );

    for (const { guild_id, last_daily_reset } of guildsResult.rows) {
      const timeSinceReset = last_daily_reset ? now.getTime() - new Date(last_daily_reset).getTime() : Infinity;
      if (timeSinceReset >= RESET_THRESHOLD_MS) {
        await resetGuild(guild_id);
      }
    }
  } catch (error) {
    logger.error('[Daily Reset] Error checking for missed reset:', error);
  }
}

/** Reset user flags for a single guild and update its last_daily_reset timestamp. */
async function resetGuild(guildId: string): Promise<number> {
  const result = await pool.query(
    `UPDATE users
     SET is_attacking_late = false,
         is_replace_me = false,
         is_replace_me_message_id = null,
         replace_me_ping_sent_today = false,
         attacking_late_ping_sent_today = false
     WHERE guild_id = $1
       AND (is_attacking_late = true
         OR is_replace_me = true
         OR is_replace_me_message_id IS NOT NULL
         OR replace_me_ping_sent_today = true
         OR attacking_late_ping_sent_today = true)`,
    [guildId],
  );

  const resetCount = result.rowCount || 0;

  await pool.query(`UPDATE server_settings SET last_daily_reset = NOW() WHERE guild_id = $1`, [guildId]);

  if (resetCount > 0) {
    logger.info(`[Daily Reset] Guild ${guildId}: reset ${resetCount} user flag(s)`);
  }

  return resetCount;
}
