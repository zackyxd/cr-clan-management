/**
 * Nudge send: refresh the race, decide whether a nudge should go out, post it, and track it.
 * Shared by the nudge scheduler (automatic) and /nudge (manual).
 *
 * Expected outcomes come back as a NudgeResult; anything unexpected throws.
 * Callers own presentation (replies, staff notices) and retry policy. See GLOSSARY.md.
 */
import { Client, MessageFlags, TextChannel } from 'discord.js';
import { pool } from '../../db.js';
import logger from '../../logger.js';
import { getRaceAttacksResult, periodTypeMap } from './service.js';
import { refreshRace } from './raceTracker.js';
import { buildNudgeComponents, getNudgeMessage, trackNudge } from './nudgeHelper.js';
import { NudgeSchedule, type NudgePosition, type NudgeSettings } from './nudgeSchedule.js';

/** The clan columns a nudge needs. */
export interface NudgeClan extends NudgeSettings {
  guild_id: string;
  clantag: string;
  clan_name: string;
  race_nudge_channel_id: string;
  race_custom_nudge_message: string | null;
}

export type NudgeTrigger =
  /** Fired by the scheduler for nudge `index` (1-based) of the clan's schedule. */
  | { kind: 'automatic'; index: number }
  /** Sent by a staff member with /nudge. */
  | { kind: 'manual'; senderId: string };

export type NudgeResult =
  | { kind: 'sent'; messageId: string }
  /** Everyone has attacked; a completion message was posted instead. */
  | { kind: 'allDone'; messageId: string }
  | { kind: 'trainingDay' }
  /** Boat completed (10k+ fame on a war day). */
  | { kind: 'pastFinishLine' }
  | { kind: 'apiUnavailable' }
  | { kind: 'channelMissing'; channelId: string };

const DISCORD_UNKNOWN_MESSAGE = 10008;

export async function sendNudge(
  client: Client,
  clan: NudgeClan,
  trigger: NudgeTrigger,
  now: Date = new Date(),
): Promise<NudgeResult> {
  const schedule = NudgeSchedule.fromClanSettings(clan);
  const nudge: NudgePosition | undefined = schedule
    ? { schedule, number: trigger.kind === 'automatic' ? trigger.index : schedule.indexAt(now) }
    : undefined;

  const channel = await client.channels.fetch(clan.race_nudge_channel_id).catch(() => null);
  if (!(channel instanceof TextChannel)) {
    return { kind: 'channelMissing', channelId: clan.race_nudge_channel_id };
  }
  const guild = channel.guild;

  // Fresh race data first: an API outage must not leave the channel without a nudge.
  const refresh = await refreshRace(clan.clantag);
  if (refresh.kind === 'apiUnavailable') return { kind: 'apiUnavailable' };
  const race = refresh.race;

  const period = periodTypeMap[race.raceData.periodType];
  if (period === 'Training') return { kind: 'trainingDay' };
  // Colosseum fame is cumulative and always passes 10k, so this only applies on war days.
  if (race.raceData.clan.fame >= 10000 && period === 'War Day') return { kind: 'pastFinishLine' };

  const attacks = await getRaceAttacksResult(guild.id, race.raceId, race.raceData, race.seasonId, race.warWeek);
  if (attacks.kind === 'apiUnavailable') return { kind: 'apiUnavailable' };

  // Look up the previous automatic nudge now, but delete it only once the new one is posted,
  // so the channel always has one.
  const previousMessageId = trigger.kind === 'automatic' ? await findPreviousAutomaticNudge(clan.clantag) : null;

  const track = (message: string, participants: Parameters<typeof trackNudge>[7], messageId: string) =>
    trackNudge(
      clan.guild_id,
      race.raceId,
      clan.clantag,
      race.warWeek,
      race.warDay,
      trigger.kind,
      message,
      participants,
      messageId,
    );

  let result: NudgeResult;
  let text = '';
  let components: Awaited<ReturnType<typeof buildNudgeComponents>> = null;
  if (attacks.kind === 'ok' && attacks.data.participants.length > 0) {
    text = await nudgeText(client, clan, guild.id, race.warDay, trigger);
    components = await buildNudgeComponents(
      guild,
      attacks.data,
      text,
      clan.race_nudge_channel_id,
      nudge,
      race.endTime ?? undefined,
    );
  }

  if (components) {
    const message = await channel.send({ flags: MessageFlags.IsComponentsV2, components: components.components });
    await track(text, components.enrichedParticipants, message.id);
    result = { kind: 'sent', messageId: message.id };
  } else {
    logger.info(`All players completed attacks for ${clan.clan_name}`);
    const completion = `✅ All players have completed their attacks for ${clan.clan_name}!`;
    const message = await channel.send({ content: completion });
    await track(completion, [], message.id);
    result = { kind: 'allDone', messageId: message.id };
  }

  if (previousMessageId) await deletePreviousNudge(channel, previousMessageId);
  return result;
}

async function nudgeText(
  client: Client,
  clan: NudgeClan,
  guildId: string,
  warDay: number,
  trigger: NudgeTrigger,
): Promise<string> {
  const message = await getNudgeMessage(guildId, clan.clantag, clan.clan_name, warDay, clan.race_custom_nudge_message);
  const sender = trigger.kind === 'manual' ? trigger.senderId : client.user?.id;
  return `${message} (Sent by <@${sender}>)`;
}

async function findPreviousAutomaticNudge(clantag: string): Promise<string | null> {
  const res = await pool.query<{ message_id: string }>(
    `
    SELECT message_id FROM race_nudges
    WHERE clantag = $1
      AND nudge_type = 'automatic'
      AND message_id IS NOT NULL
    ORDER BY nudge_time DESC
    LIMIT 1
    `,
    [clantag],
  );
  return res.rows[0]?.message_id ?? null;
}

async function deletePreviousNudge(channel: TextChannel, messageId: string): Promise<void> {
  try {
    const old = await channel.messages.fetch(messageId);
    await old.delete();
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    if (code !== DISCORD_UNKNOWN_MESSAGE) {
      logger.warn(`Could not delete previous nudge message ${messageId}: ${(error as Error)?.message ?? error}`);
    }
  }
}
