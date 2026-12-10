/**
 * Discord side effects of a war day ending, registered once at startup.
 * They only format and post what the race tracker already computed.
 */
import { Client, TextChannel } from 'discord.js';
import { pool } from '../../db.js';
import logger from '../../logger.js';
import { buildAttacksEmbed, buildRaceEmbed } from './embedBuilders.js';
import { resetCustomNudgeMessageOnNewDay } from './nudgeHelper.js';
import { onWarDayEnded, type WarDayEnded } from './raceTracker.js';

export function registerWarDayEndedHandlers(client: Client): void {
  onWarDayEnded((event) => postDaySummaries(client, event));
  onWarDayEnded((event) => resetCustomNudgeMessages(client, event));
}

/** Post the finished day's race standings and remaining attacks to each guild's staff channel. */
export async function postDaySummaries(client: Client, event: WarDayEnded): Promise<void> {
  const channels = await pool.query<{ guild_id: string; staff_channel_id: string }>(
    `SELECT DISTINCT guild_id, staff_channel_id
     FROM clans
     WHERE clantag = $1 AND staff_channel_id IS NOT NULL AND eod_stats_enabled AND guild_id = ANY($2)`,
    [event.clantag, event.guilds.map((g) => g.guildId)],
  );

  for (const { guild_id: guildId, staff_channel_id: channelId } of channels.rows) {
    const day = event.guilds.find((g) => g.guildId === guildId);
    if (!day?.stats) continue;

    try {
      const channel = await client.channels.fetch(channelId).catch(() => null);
      if (!(channel instanceof TextChannel)) {
        logger.warn(`[Day Summary] Staff channel ${channelId} not found or not a text channel`);
        continue;
      }

      const raceEmbed = buildRaceEmbed(day.stats, event.clantag, event.seasonId, event.week, event.day, null);
      const embeds = [raceEmbed];
      if (day.attacks) {
        const attacksEmbed = await buildAttacksEmbed(guildId, day.attacks, event.raceData, null, false);
        attacksEmbed.setURL(null); // a shared URL would make Discord merge it with the race embed
        attacksEmbed.setTimestamp();
        embeds.push(attacksEmbed);
      } else {
        raceEmbed.setTimestamp();
      }

      await channel.send({ embeds });
    } catch (error) {
      logger.error(`[Day Summary] Failed to post to channel ${channelId}:`, error);
    }
  }
}

async function resetCustomNudgeMessages(client: Client, event: WarDayEnded): Promise<void> {
  for (const { guildId } of event.guilds) {
    await resetCustomNudgeMessageOnNewDay(client, guildId, event.clantag);
  }
}
