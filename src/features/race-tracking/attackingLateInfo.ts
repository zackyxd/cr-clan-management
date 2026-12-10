import { pool } from '../../db.js';
import { CR_API } from '../../api/CR_API.js';
import { NudgeSchedule } from './nudgeSchedule.js';
import logger from '../../logger.js';

const GENERIC_LATE_INFO =
  "You will be skipped for the first half of your clan's nudges and pinged during the last half.";

/**
 * Build the explanation shown to a user after marking themselves attacking-late.
 *
 * If the user has exactly one linked account, look up that account's current clan
 * (no battle-log guessing) and append the time of the next nudge that will ping
 * them — but only if that nudge is still upcoming in the current war day.
 * Otherwise return the generic "last half of nudges" message.
 */
export async function buildAttackingLateInfo(guildId: string, discordId: string): Promise<string> {
  try {
    const linked = await pool.query(
      `SELECT playertag FROM user_playertags WHERE guild_id = $1 AND discord_id = $2`,
      [guildId, discordId],
    );
    if (linked.rows.length !== 1) return GENERIC_LATE_INFO;

    const playerRes = await CR_API.getPlayer(linked.rows[0].playertag);
    if (!playerRes.ok) return GENERIC_LATE_INFO;
    const player = playerRes.data;
    if (!player.clan?.tag) return GENERIC_LATE_INFO;

    const clanRes = await pool.query(
      `SELECT clan_name, nudge_method, race_nudge_start_hour, race_nudge_start_minute,
              race_nudge_interval_hours, race_nudge_hours_before_array
       FROM clans
       WHERE guild_id = $1 AND clantag = $2`,
      [guildId, player.clan.tag],
    );
    if (clanRes.rows.length === 0) return GENERIC_LATE_INFO;

    const clan = clanRes.rows[0];
    const schedule = NudgeSchedule.fromClanSettings(clan);
    if (!schedule) return GENERIC_LATE_INFO;

    if (schedule.total === 1) {
      return `${GENERIC_LATE_INFO}\n\n-# ${clan.clan_name} only has 1 nudge configured, so you will still be pinged.`;
    }

    const now = new Date();
    const next = schedule.nextFullPing(now);
    if (next !== null) {
      const unixTimestamp = Math.floor(schedule.occurrenceOf(next, now).getTime() / 1000);
      return `${GENERIC_LATE_INFO}\n\n-# All members for ${clan.clan_name} will be pinged on the <t:${unixTimestamp}:t> nudge (${next}/${schedule.total}).`;
    }

    // No full-ping nudges left in the current war day
    return GENERIC_LATE_INFO;
  } catch (error) {
    logger.error('Error building attacking-late info:', error);
    return GENERIC_LATE_INFO;
  }
}
