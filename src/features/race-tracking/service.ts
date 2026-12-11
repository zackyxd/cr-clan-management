/**
 * Race Tracking Service Layer
 *
 * High-level functions that wrap API calls and database operations.
 * These functions are called by commands and return processed, ready-to-display data.
 */

import { pool } from '../../db.js';
import { CR_API } from '../../api/CR_API.js';
import type { Clan, CurrentRiverRace, RiverRaceLogSuccess } from '../../api/CR_API.js';
import type { RaceAttacksData, RaceHistoryData, RaceStatsData } from './types.js';
import { Client, EmbedBuilder, TextChannel } from 'discord.js';
import { EmbedColor } from '../../types/EmbedUtil.js';
import { getEmoji, hasEmoji } from '../../utils/emoji.js';
import logger from '../../logger.js';

export const periodTypeMap: { [key: string]: string } = {
  training: 'Training',
  warDay: 'War Day',
  colosseum: 'Colosseum',
};

/**
 * Get badge emoji with optional suffix fallback.
 * If suffix is provided, tries badgeId_suffix first, then falls back to badgeId.
 *
 * @param badgeId - Badge ID number from Clash Royale API
 * @param suffix - Optional suffix (e.g., '4k', '5k')
 * @returns Formatted emoji string
 *
 * @example
 * ```ts
 * getBadgeEmoji(16000001, '5k'); // Tries '16000001_5k', falls back to '16000001'
 * getBadgeEmoji(16000001);        // Returns '16000001' emoji
 * ```
 */
export function getBadgeEmoji(badgeId: number, suffix?: string): string {
  const badgeIdStr = badgeId === 0 ? '00' : badgeId.toString();

  if (suffix) {
    const withSuffix = `${badgeIdStr}_${suffix}`;
    if (hasEmoji(withSuffix)) {
      return getEmoji(withSuffix);
    }
  }

  return getEmoji(badgeIdStr);
}

/**
 * Get badge emoji with automatic suffix based on clan score.
 * Determines suffix from score: 5000+ = '5k', 4000+ = '4k', else no suffix.
 *
 * @param badgeId - Badge ID number from Clash Royale API
 * @param clanScore - Clan score/trophies
 * @returns Formatted emoji string with appropriate suffix
 *
 * @example
 * ```ts
 * getClanBadgeEmoji(16000001, 5200); // Tries '16000001_5k', falls back to '16000001'
 * getClanBadgeEmoji(16000001, 4500); // Tries '16000001_4k', falls back to '16000001'
 * getClanBadgeEmoji(16000001, 3000); // Returns '16000001' emoji (no suffix)
 * ```
 */
export function getClanBadgeEmoji(badgeId: number, clanScore: number): string {
  let suffix: string | undefined;

  if (clanScore >= 5000) {
    suffix = '5k';
  } else if (clanScore >= 4000) {
    suffix = '4k';
  }

  return getBadgeEmoji(badgeId, suffix);
}

/**
 * Convert internal day number to display-friendly number.
 * Training days are stored as negative (-1 to -7), convert to positive for display.
 *
 * @param day - Internal day number
 * @returns Positive day number for display
 */
export function getDayForDisplay(day: number): number {
  return Math.abs(day);
}

/**
 * Get attack information for a clan's race.
 * Uses HYBRID approach: Fresh data for requested clan, recent cache for cross-clan totals.
 *
 * Returns list of participants with attacks remaining, flagging cross-clan attackers.
 *
 * @param guildId - Discord guild ID
 * @param raceData - Current river race data from API
 * @param seasonId - Season ID
 * @param warWeek - War week number
 * @returns Processed attack data ready for display
 */
export async function getRaceAttacks(
  guildId: string,
  raceId: number,
  raceData: CurrentRiverRace,
  seasonId: number | null,
  warWeek: number,
): Promise<RaceAttacksData | null> {
  const result = await getRaceAttacksResult(guildId, raceId, raceData, seasonId, warWeek);
  return result.kind === 'ok' ? result.data : null;
}

export type RaceAttacksResult =
  | { kind: 'ok'; data: RaceAttacksData }
  | { kind: 'none' } // no active members to report on
  | { kind: 'apiUnavailable' }; // the clan member list couldn't be fetched

/** Like getRaceAttacks, but tells "the CR API failed" apart from "nobody to report". */
export async function getRaceAttacksResult(
  guildId: string,
  raceId: number,
  raceData: CurrentRiverRace,
  seasonId: number | null,
  warWeek: number,
): Promise<RaceAttacksResult> {
  const clanRes = await CR_API.getClan(raceData.clan.tag);
  if (!clanRes.ok) {
    logger.error(`[getRaceAttacks] Failed to fetch clan data for ${raceData.clan.tag}: ${clanRes.error.reason}`);
    return { kind: 'apiUnavailable' };
  }
  const data = await buildRaceAttacks(guildId, raceId, raceData, seasonId, warWeek, clanRes.data);
  return data ? { kind: 'ok', data } : { kind: 'none' };
}

export async function buildRaceAttacks(
  guildId: string,
  raceId: number,
  raceData: CurrentRiverRace,
  seasonId: number | null,
  warWeek: number,
  clanData: Clan,
): Promise<RaceAttacksData | null> {
  const members = clanData.memberList;
  if (!members || members.length === 0) {
    logger.warn(`[getRaceAttacks] No members found for clan ${raceData.clan.tag}`);
    return null;
  }

  const memberTags = new Set(members.map((m) => m.tag));
  const memberRoles = new Map(members.map((m) => [m.tag, (m as Record<string, unknown>).role as string | undefined]));
  const activeMembers = raceData.clan.participants.filter((p) => memberTags.has(p.tag) || p.decksUsedToday > 0);

  if (activeMembers.length === 0) {
    return null;
  }

  // Check if boat is completed (10k+ fame)
  const isBoatCompleted = raceData.clan.fame >= 10000 && periodTypeMap[raceData.periodType] === 'War Day';

  // Get cross-clan attack totals from DB
  const playertags = activeMembers.map((m) => m.tag);

  const currentDay = getWarDay(raceData);
  const attacksQuery = await pool.query(
    `
    SELECT 
      rpt.race_id,
      rpt.playertag,
      rpt.player_name,
      rpt.clans_attacked_in,
      rpt.clan_names_attacked_in,
      u.ping_user,
      u.is_replace_me,
      u.is_attacking_late,
      u.is_permanent_attacking_late,
      up.discord_id,
      -- Compute total across all guild clans FOR CURRENT DAY ONLY
      (SELECT COALESCE(SUM(rpt2.decks_used_today), 0)
       FROM race_participant_tracking rpt2
       JOIN river_races rr2 ON rpt2.race_id = rr2.race_id
       JOIN clans c2 ON c2.clantag = rr2.clantag AND c2.guild_id = $1
       WHERE rpt2.playertag = rpt.playertag
         AND rr2.current_week = $2
         AND rpt2.current_day = $3
         AND ((rr2.season_id = $6 AND $6 IS NOT NULL) OR (rr2.season_id IS NULL AND $6 IS NULL))
      ) as total_attacks
    FROM race_participant_tracking rpt
    LEFT JOIN user_playertags up ON rpt.playertag = up.playertag AND up.guild_id = $1
    LEFT JOIN users u ON up.discord_id = u.discord_id AND u.guild_id = $1
    WHERE rpt.race_id = $4
      AND rpt.playertag = ANY($5)
  `,
    [guildId, warWeek, currentDay, raceId, playertags, seasonId],
  );

  // Build map of player attack data
  const playerAttackMap = new Map<
    string,
    {
      totalDecks: number;
      clansAttackedIn: string[];
      clanNamesAttackedIn: string[];
      pingUser: string;
      isReplacementPlayer: boolean;
      isAttackingLate: boolean;
      isPermanentAttackingLate: boolean;
      discordId: string | null;
    }
  >();
  for (const row of attacksQuery.rows) {
    playerAttackMap.set(row.playertag, {
      totalDecks: row.total_attacks,
      clansAttackedIn: row.clans_attacked_in || [],
      clanNamesAttackedIn: row.clan_names_attacked_in || [],
      pingUser: row.ping_user ?? 'regular',
      isReplacementPlayer: row.is_replace_me || false,
      isAttackingLate: row.is_attacking_late || false,
      isPermanentAttackingLate: row.is_permanent_attacking_late || false,
      discordId: row.discord_id || null,
    });
  }

  // Include ALL active members (those who haven't done 4 attacks OR split attacks across clans)
  // OR if boat is completed, show who DID attack today
  const playersNeedingAttacks = activeMembers
    .map((member) => {
      const attackData = playerAttackMap.get(member.tag);
      const totalAttacks = attackData?.totalDecks || 0;
      const clantagsAttacked = attackData?.clansAttackedIn || [];
      const clansAttackedNames = attackData?.clanNamesAttackedIn || [];
      const isInClan = memberTags.has(member.tag);

      // Check if they're in this clan but attacked elsewhere
      const hasAttackedElsewhere = isInClan && member.decksUsedToday === 0 && clansAttackedNames.length > 0;

      return {
        playertag: member.tag,
        playerName: member.name,
        attacksUsedToday: member.decksUsedToday,
        attacksRemaining: 4 - totalAttacks,
        fame: member.fame,
        totalDecksUsed: member.decksUsed,
        clantag: raceData.clan.tag,
        clanName: raceData.clan.name,
        clansAttackedIn: clansAttackedNames,
        isSplitAttacker: clantagsAttacked.length > 1,
        isInClan,
        hasAttackedElsewhere,
        pingUser: attackData?.pingUser ?? 'regular',
        clanRole: memberRoles.get(member.tag),
        isReplacementPlayer: attackData?.isReplacementPlayer || false,
        isAttackingLate: attackData?.isAttackingLate || false,
        isPermanentAttackingLate: attackData?.isPermanentAttackingLate || false,
        discordUserId: attackData?.discordId || undefined,
      };
    })
    .filter((p) => {
      // If boat is completed, show who DID attack today
      if (isBoatCompleted) {
        return p.attacksUsedToday > 0;
      }
      // Otherwise, show incomplete attacks or special cases
      return p.attacksRemaining > 0 || p.isSplitAttacker || p.hasAttackedElsewhere;
    });

  // Sort by attacks remaining (most needed first), then alphabetically by name
  // For boat completion, sort by attacks used today (most attacks first)
  const participants = playersNeedingAttacks.sort((a, b) => {
    if (isBoatCompleted) {
      // Sort by attacks used today descending, then by name
      if (b.attacksUsedToday !== a.attacksUsedToday) {
        return b.attacksUsedToday - a.attacksUsedToday;
      }
      return a.playerName.localeCompare(b.playerName);
    }

    // Normal sorting
    if (b.attacksRemaining !== a.attacksRemaining) {
      return b.attacksRemaining - a.attacksRemaining;
    }
    return a.playerName.localeCompare(b.playerName);
  });

  // Calculate totals
  const totalDecksUsed = raceData.clan.participants.reduce((sum, p) => sum + p.decksUsed, 0);
  const totalDecksUsedToday = raceData.clan.participants.reduce((sum, p) => sum + p.decksUsedToday, 0);
  const totalAttacksRemaining = 200 - totalDecksUsedToday;

  // Count unique participants who attacked today (max 50)
  const participantsWhoAttacked = raceData.clan.participants.filter((p) => p.decksUsedToday > 0).length;
  const availableAttackers = 50 - participantsWhoAttacked;

  return {
    clanInfo: {
      clantag: raceData.clan.tag,
      name: raceData.clan.name,
      fame: raceData.clan.fame,
      totalDecksUsed,
      totalDecksUsedToday,
    },
    participants,
    totalAttacksRemaining,
    availableAttackers,
    raceDay: getWarDay(raceData),
    raceState: raceData.periodType,
    seasonId,
    warWeek,
    raceId: attacksQuery.rows[0].race_id,
    isBoatCompleted,
  };
}

/**
 * Get race statistics for a clan.
 * Returns overall race info, stats, and top contributors.
 *
 * @param guildId - Discord guild ID
 * @param clantag - Clan tag (normalized with #)
 * @returns Race statistics ready for display
 */
export function getRaceStats(_guildId: string, data: CurrentRiverRace): RaceStatsData | null {
  // TODO: Implement
  // 1. Call getCurrentRiverRace(clantag)
  // 2. Get or create race record
  // 3. Calculate stats:
  //    - Total participants
  //    - Total attacks used today
  //    - Average fame per participant
  //    - Rank (position in clans array)
  // 4. Get top 5 contributors by fame
  // 5. Return formatted stats

  if (periodTypeMap[data.periodType] === 'Training') {
    const sorted = [...data.clans].sort(function (a, b) {
      const nameA = a.name;
      const nameB = b.name;
      return nameA.localeCompare(nameB);
    });
    return {
      type: 'training',
      day: getWarDay(data),
      week: getWarWeek(data),
      clans: sorted.map((clan) => ({
        clantag: clan.tag,
        name: clan.name,
        fame: clan.fame,
        attacksUsedToday: clan.participants.reduce((sum, p) => sum + p.decksUsedToday, 0),
        participantCount: clan.participants.filter((p) => p.decksUsedToday > 0).length,
        badgeId: getClanBadgeEmoji(clan.badgeId, clan.clanScore),
      })),
    };
  }

  if (periodTypeMap[data.periodType] === 'Colosseum') {
    const warDay = getWarDay(data);

    // Calculate projected fame for each clan and sort by it
    const clansWithProjected = data.clans.map((clan) => {
      const attacksUsedToday = clan.participants.reduce((sum, p) => sum + p.decksUsedToday, 0);

      let totalDecksUsed = 0;
      if (warDay !== 1) {
        totalDecksUsed = warDay * 200 - 200;
      }
      const totalDecks = attacksUsedToday + totalDecksUsed;
      const average = totalDecks > 0 ? clan.fame / totalDecks : 0;
      const projectedFameRaw =
        clan.fame + Math.round(200 * (4 - warDay) * average) + Math.round((200 - attacksUsedToday) * average);
      const projectedFame = Math.round(projectedFameRaw / 50) * 50;

      return {
        clantag: clan.tag,
        name: clan.name,
        fame: clan.fame,
        participantCount: clan.participants.filter((p) => p.decksUsedToday > 0).length,
        attacksUsedToday,
        coloAverage: average,
        projectedFame,
        badgeId: getClanBadgeEmoji(clan.badgeId, clan.clanScore),
      };
    });

    // Sort by projected fame descending
    const sorted = clansWithProjected.sort((a, b) => b.projectedFame - a.projectedFame);

    // Add ranks
    return {
      type: 'colosseum',
      day: warDay,
      week: getWarWeek(data),
      clans: sorted.map((clan, index) => ({
        ...clan,
        projectedRank: getOrdinal(index + 1),
      })),
    };
  }

  // War Day
  const warDay = getWarDay(data);

  // Calculate projected fame for each clan
  const clansWithProjected = data.clans.map((clan) => {
    const attacksUsedToday = clan.participants.reduce((sum, p) => sum + p.decksUsedToday, 0);
    const average = attacksUsedToday > 0 ? (clan.periodPoints ?? 0) / attacksUsedToday : 0;
    const projectedFameRaw = (clan.periodPoints ?? 0) + Math.round((200 - attacksUsedToday) * average);
    const projectedFame = Math.round(projectedFameRaw / 50) * 50;
    const isBoatCompleted = clan.fame >= 10000 && periodTypeMap[data.periodType] === 'War Day'; // Boat completed at 10k+ fame

    return {
      clantag: clan.tag,
      name: clan.name,
      fame: clan.periodPoints ?? 0,
      boatPoints: clan.fame,
      participantCount: clan.participants.filter((p) => p.decksUsedToday > 0).length,
      attacksUsedToday,
      average,
      projectedFame,
      isBoatCompleted,
      badgeId: getClanBadgeEmoji(clan.badgeId, clan.clanScore),
    };
  });

  // Sort by projected fame descending for ranking
  const sortedByProjected = [...clansWithProjected].sort((a, b) => b.projectedFame - a.projectedFame);

  // Also sort by current fame for current rank
  // Boat-completed clans (10k+) always come first
  const sortedByFame = [...clansWithProjected].sort((a, b) => {
    // Boat completed clans always rank first
    if (a.isBoatCompleted && !b.isBoatCompleted) return -1;
    if (!a.isBoatCompleted && b.isBoatCompleted) return 1;

    // If both completed or both not completed, sort by fame
    if (a.fame === b.fame) {
      return -1; // A comes first
    }
    return b.fame - a.fame; // Descending order
  });

  return {
    type: 'warDay',
    day: warDay,
    week: getWarWeek(data),
    clans: sortedByFame.map((clan, index) => {
      // Find projected rank for this clan
      const projectedRankNum = sortedByProjected.findIndex((c) => c.clantag === clan.clantag) + 1;
      return {
        ...clan,
        rank: index + 1,
        projectedRank: getOrdinal(projectedRankNum),
      };
    }),
  };
}

function getOrdinal(num: number): string {
  const suffixes = ['th', 'st', 'nd', 'rd'];
  const value = num % 100;

  // Handle special cases for 11th, 12th, 13th
  if (value >= 11 && value <= 13) {
    return num + 'th';
  }

  // Get the last digit and use appropriate suffix
  const lastDigit = num % 10;
  return num + (suffixes[lastDigit] || 'th');
}

/**
 * Get historical race data for a specific day.
 *
 * @param guildId - Discord guild ID
 * @param clantag - Clan tag (normalized with #)
 * @param day - Race day (1-4)
 * @returns Historical snapshot data or null if not found
 */
export async function getRaceHistory(
  _guildId: string,
  _clantag: string,
  _day: number,
): Promise<RaceHistoryData | null> {
  // TODO: Implement
  // 1. Query river_races to get race_id for clan
  // 2. Query race_day_snapshots for specific day
  // 3. Parse snapshot_data JSONB
  // 4. Return formatted historical data

  throw new Error('Not implemented yet');
}

/**
 * Update participant tracking for a race.
 * Stores current state for each player in each clan (no cross-clan aggregation stored).
 *
 * @param raceId - Race ID
 * @param participants - Array of participants from API
 * @param clantag - Current clan tag
 */
export async function updateParticipantTracking(
  raceId: number,
  participants: Array<{
    tag: string;
    name: string;
    fame: number;
    decksUsed: number;
    decksUsedToday: number;
  }>,
  clantag: string,
): Promise<void> {
  // TODO: Implement
  // 1. For each participant with decksUsed >= 1:
  //    a. Build clans_attacked_in array (query where this player has decks_used >= 1)
  //    b. UPSERT into race_participant_tracking
  //       - Store only this clan's data (decks_used, decks_used_today)
  //       - Update clans_attacked_in array
  //       - Do NOT compute or store total_decks_today_all_clans (computed dynamically)
  // 2. Handle players who left clan (remove from tracking or mark inactive)

  if (!participants || participants.length === 0) {
    logger.warn(`No participants to track for ${clantag}`);
    return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Get active tags
    const activeTags = participants.map((p) => p.tag);

    const clanAttackMap = await client.query(
      `
      SELECT
        rpt.playertag,
        array_agg(DISTINCT rpt.clantag) as clans,
        array_agg(DISTINCT rpt.clan_name) as clan_names
      FROM race_participant_tracking rpt
      JOIN river_races rr ON rpt.race_id = rr.race_id
      JOIN river_races rr_self ON rr_self.race_id = $1
      WHERE rr.current_week = rr_self.current_week
        AND rpt.current_day = rr_self.current_day
        AND ((rr.season_id = rr_self.season_id AND rr_self.season_id IS NOT NULL) OR (rr.season_id IS NULL AND rr_self.season_id IS NULL))
        AND rpt.playertag = ANY($2)
        AND rpt.decks_used_today > 0
      GROUP BY rpt.playertag
    `,
      [raceId, activeTags],
    );

    const playerClanMap = new Map<string, { tags: string[]; names: string[] }>();
    for (const row of clanAttackMap.rows) {
      playerClanMap.set(row.playertag, {
        tags: row.clans || [],
        names: row.clan_names || [],
      });
    }

    // Build bulk upset values (multi-row insert)
    const values: (number | string | string[])[] = [];
    const placeholders: string[] = [];
    let paramIndex = 1;

    // Get clan name from race data
    const clanNameQuery = await client.query(`SELECT clan_name, current_day FROM river_races WHERE race_id = $1`, [
      raceId,
    ]);
    const currentClanName = clanNameQuery.rows[0]?.clan_name || '';
    const currentDay = clanNameQuery.rows[0]?.current_day || 0;

    for (const p of participants) {
      // get clans this player attacked in, ensure current clan included IF they attacked
      const clanData = playerClanMap.get(p.tag) || { tags: [], names: [] };
      const clansAttackedTags = [...clanData.tags];
      const clansAttackedNames = [...clanData.names];

      // Only add current clan to the list if they actually attacked here
      if (p.decksUsedToday > 0 && !clansAttackedTags.includes(clantag)) {
        clansAttackedTags.push(clantag);
        clansAttackedNames.push(currentClanName);
      }

      values.push(
        raceId,
        p.tag,
        p.name,
        clantag,
        currentClanName,
        currentDay,
        p.fame,
        p.decksUsed,
        p.decksUsedToday,
        clansAttackedTags,
        clansAttackedNames,
      );
      placeholders.push(
        `($${paramIndex}, $${paramIndex + 1}, $${paramIndex + 2}, $${paramIndex + 3}, $${paramIndex + 4}, $${paramIndex + 5}, $${paramIndex + 6}, $${paramIndex + 7}, $${paramIndex + 8}, $${paramIndex + 9}, $${paramIndex + 10})`,
      );
      paramIndex += 11;
    }

    if (placeholders.length > 0) {
      // Single multi-row upsert
      await client.query(
        `
        INSERT into race_participant_tracking
          (race_id, playertag, player_name, clantag, clan_name, current_day, fame, decks_used, decks_used_today, clans_attacked_in, clan_names_attacked_in)
        VALUES ${placeholders.join(', ')}
        ON CONFLICT (race_id, playertag, clantag)
        DO UPDATE SET 
          player_name = EXCLUDED.player_name,
          clan_name = EXCLUDED.clan_name,
          current_day = EXCLUDED.current_day,
          fame = EXCLUDED.fame,
          decks_used = EXCLUDED.decks_used,
          decks_used_today = EXCLUDED.decks_used_today,
          clans_attacked_in = EXCLUDED.clans_attacked_in,
          clan_names_attacked_in = EXCLUDED.clan_names_attacked_in,
          last_updated = NOW()
        `,
        values,
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error('Error updating participant tracking:', error);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Get Discord user IDs for linked player tags.
 *
 * @param guildId - Discord guild ID
 * @param playertags - Array of player tags to look up
 * @returns Map of playerTag -> userId
 */
export async function getLinkedPlayers(guildId: string, playertags: string[]): Promise<Map<string, string>> {
  // TODO: Implement
  // Join user_playertags table to get discord ids
  // Return as Map for easy lookup

  const linkedPlayers = new Map<string, string>();

  const result = await pool.query(
    `SELECT playertag, discord_id FROM user_playertags WHERE guild_id = $1 AND playertag = ANY($2)`,
    [guildId, playertags],
  );

  for (const row of result.rows) {
    linkedPlayers.set(row.playertag, row.discord_id);
  }

  return linkedPlayers;
}

export function detectSeasonId(rrLog: RiverRaceLogSuccess, raceData: CurrentRiverRace): number | null {
  if (rrLog.items.length === 0) {
    return null;
  }

  const lastRace = rrLog.items[0];

  // Parse custom date format: 20260330T094406.000Z -> 2026-03-30T09:44:06.000Z
  const dateStr = lastRace.createdDate;
  const isoDateStr = `${dateStr.slice(0, 4)}-${dateStr.slice(4, 6)}-${dateStr.slice(6, 8)}T${dateStr.slice(9, 11)}:${dateStr.slice(11, 13)}:${dateStr.slice(13)}`;

  const createdDate = new Date(isoDateStr);
  const daysSinceCreated = (Date.now() - createdDate.getTime()) / (1000 * 60 * 60 * 24);

  // Old data, can't confirm season id / week
  if (daysSinceCreated > 8) {
    return null;
  }

  const clansWithHighestTrophies = lastRace.standings.filter((standing) => standing.trophyChange >= 20);
  const wasColosseumWeek = clansWithHighestTrophies.length >= 2;
  if (wasColosseumWeek) {
    // The log may report the colosseum as finished slightly before the live race data
    // (raceData) catches up. While raceData still shows the colosseum as ongoing,
    // keep treating it as the old season to avoid creating a duplicate "phantom"
    // week 4 row under the new season id.
    if (raceData.periodType === 'colosseum') {
      return lastRace.seasonId;
    }
    return lastRace.seasonId + 1;
  } else {
    // Same season
    return lastRace.seasonId;
  }
}

export function getWarWeek(raceData: CurrentRiverRace): number {
  return raceData.sectionIndex + 1;
}

export function getWarDay(raceData: CurrentRiverRace): number {
  switch (raceData.periodType) {
    case 'training':
      return -((raceData.periodIndex % 7) + 1); // -1 to -7 for training days
    default:
      return (raceData.periodIndex % 7) - 2; // 1 to 4 for war/colosseum days
  }
}

export async function postRacePingsToChannels(
  client: Client,
  guildId: string,
  playertags: Array<string>,
  type: 'replace' | 'late',
  messages?: Map<string, string>, // Optional map of playertag -> message
  sourceMessageUrl?: string, // Optional jump link to the message that triggered this ping
): Promise<void> {
  if (!playertags || playertags.length === 0) {
    logger.warn('[Race Pings] No playertags provided');
    return;
  }

  // Structure to hold player data grouped by channel
  const channelData = new Map<
    string,
    {
      channelId: string;
      rolePing: string;
      players: Array<{ name: string; tag: string; clans: string[]; message?: string }>;
    }
  >();

  // Collect all player data and their associated clans
  for (const tag of playertags) {
    const battleLogRes = await CR_API.getBattleLog(tag);
    if (!battleLogRes.ok) continue;
    const battleLog = battleLogRes.data;

    const playerRes = await CR_API.getPlayer(tag);
    if (!playerRes.ok) continue;
    const player = playerRes.data;

    const clansApplicable = new Set<string>();

    // Add current clan
    if (player?.clan?.tag) {
      clansApplicable.add(player.clan.tag);
    }

    // Add clans from battle log
    battleLog.forEach((battle) => {
      if (battle.team && battle.team.length > 0 && battle.gameMode.name !== 'TeamVsTeam') {
        battle.team.forEach((teamPlayer) => {
          if (teamPlayer.clan && teamPlayer.clan.tag && !clansApplicable.has(teamPlayer.clan.tag)) {
            clansApplicable.add(teamPlayer.clan.tag);
          }
        });
      }
    });

    const clanTags = Array.from(clansApplicable);
    if (clanTags.length === 0) continue;

    // Query clans table for matching clan tags with race_ping_channel_id
    const clansQuery = await pool.query(
      `SELECT clantag, clan_name, race_ping_channel_id, ping_replace_me_role_id
       FROM clans 
       WHERE guild_id = $1 
         AND clantag = ANY($2) 
         AND race_ping_channel_id IS NOT NULL`,
      [guildId, clanTags],
    );

    if (clansQuery.rows.length === 0) continue;

    // Group data by channel
    for (const clan of clansQuery.rows) {
      const channelId = clan.race_ping_channel_id;

      if (!channelData.has(channelId)) {
        channelData.set(channelId, {
          channelId,
          rolePing: clan.ping_replace_me_role_id && type === 'replace' ? `<@&${clan.ping_replace_me_role_id}>` : '',
          players: [],
        });
      }

      const channelInfo = channelData.get(channelId)!;

      // Check if player already added to this channel
      const existingPlayer = channelInfo.players.find((p) => p.tag === tag);
      if (existingPlayer) {
        // Add clan if not already in the list
        if (!existingPlayer.clans.includes(clan.clan_name)) {
          existingPlayer.clans.push(clan.clan_name);
        }
      } else {
        // Add new player entry
        const playerMessage = messages?.get(tag);
        channelInfo.players.push({
          name: player.name,
          tag: tag,
          clans: [clan.clan_name],
          message: playerMessage,
        });
      }
    }
  }

  // Send one embed per channel with all players
  const pingType = type === 'replace' ? '⚠️ Replace Me' : '⏰ Attacking Late';
  const embedColor = type === 'replace' ? EmbedColor.FAIL : EmbedColor.WARNING;

  for (const [channelId, data] of channelData) {
    try {
      const channel = await client.channels.fetch(channelId);
      if (!channel || !channel.isTextBased()) {
        logger.warn(`[Race Pings] Channel ${channelId} not found or not text-based`);
        continue;
      }

      // Get message (all players from one user will have the same message)
      const userMessage = data.players[0]?.message;

      // Build embed description with all players
      const playerLines = data.players.map((player) => {
        const clanList = player.clans.join(', ');
        return `* [${player.name}](<https://royaleapi.com/player/${player.tag.substring(1)}>) (${clanList})`;
      });

      let description = `**${pingType}**\n`;
      if (userMessage) {
        description += `_"${userMessage}"_\n\n`;
      }
      description += playerLines.join('\n');
      if (sourceMessageUrl) {
        description += `\n-# [Jump to original message](${sourceMessageUrl})`;
      }

      const embed = new EmbedBuilder().setDescription(description).setColor(embedColor).setTimestamp();

      await (channel as TextChannel).send({
        embeds: [embed],
        content: data.rolePing,
      });
    } catch (error) {
      logger.error(`[Race Pings] Failed to send message to channel ${channelId}:`, error);
    }
  }
}
