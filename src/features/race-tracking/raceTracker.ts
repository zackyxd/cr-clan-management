/**
 * Race tracker: refresh a clan's river race from the CR API and detect when a war day has ended.
 *
 * - All API data a refresh needs is fetched before anything is written. If any call fails,
 *   refreshRace returns apiError and the database is untouched, so the next refresh retries
 *   (including a pending rollover, whose old-day data is still stored).
 * - When a war day ends, the race update and each guild's day snapshot commit in one transaction,
 *   then the war-day-ended handlers registered at startup run (staff summary, nudge message reset).
 *
 * See GLOSSARY.md: Race refresh, War day ended, Day snapshot.
 */
import type { PoolClient } from 'pg';
import { pool } from '../../db.js';
import logger from '../../logger.js';
import { CR_API, type Clan, type ClashApiError, type CurrentRiverRace } from '../../api/CR_API.js';
import {
  buildRaceAttacks,
  detectSeasonId,
  getRaceStats,
  getWarDay,
  getWarWeek,
  periodTypeMap,
  updateParticipantTracking,
} from './service.js';
import type { RaceAttacksData, RaceStatsData, RaceUpdateResult } from './types.js';

/** apiError: a Clash API call failed (the clan doesn't exist, the API is down, ...); nothing was written. */
export type RaceRefresh = { kind: 'ok'; race: RaceUpdateResult } | { kind: 'apiError'; error: ClashApiError };

/** One guild's view of the war day that just ended. */
export interface EndedDayForGuild {
  guildId: string;
  /** null when nobody in the clan was active that day. */
  attacks: RaceAttacksData | null;
  stats: RaceStatsData | null;
}

export interface WarDayEnded {
  clantag: string;
  raceId: number;
  seasonId: number | null;
  week: number;
  day: number;
  /** Race data as it stood at the end of the day. */
  raceData: CurrentRiverRace;
  guilds: EndedDayForGuild[];
}

export type WarDayEndedHandler = (event: WarDayEnded) => Promise<void>;

/** A rollover seen again within this window is the same rollover (the CR API can flap around the reset). */
const DUPLICATE_ROLLOVER_WINDOW_MS = 15 * 60 * 1000;

const handlers = new Set<WarDayEndedHandler>();
const ongoingRefreshes = new Map<string, Promise<RaceRefresh>>();

/** Register a handler for every war day that ends. Returns a function that unregisters it. */
export function onWarDayEnded(handler: WarDayEndedHandler): () => void {
  handlers.add(handler);
  return () => handlers.delete(handler);
}

/**
 * Refresh a clan's race. Concurrent refreshes of the same clan share one in-flight update.
 * War-day-ended handlers have finished by the time this resolves.
 */
export function refreshRace(clantag: string): Promise<RaceRefresh> {
  const existing = ongoingRefreshes.get(clantag);
  if (existing) return existing;

  const refresh = performRefresh(clantag).finally(() => ongoingRefreshes.delete(clantag));
  ongoingRefreshes.set(clantag, refresh);
  return refresh;
}

interface StoredRace {
  race_id: number;
  current_day: number;
  current_data: CurrentRiverRace | null;
  season_id: number | null;
  current_week: number;
  end_time: Date | null;
}

/** The finished day a refresh will snapshot and announce. */
interface EndingDay {
  raceId: number;
  raceData: CurrentRiverRace;
  seasonId: number | null;
  week: number;
  day: number;
}

async function performRefresh(clantag: string): Promise<RaceRefresh> {
  // 1. Fetch from the API. Nothing is written until every call has succeeded.
  const raceRes = await CR_API.getCurrentRiverRace(clantag);
  if (!raceRes.ok) {
    // notFound (no river race for this clan) is expected; the caller reports it.
    if (raceRes.error.kind !== 'notFound') {
      logger.error(`[Race Refresh] Failed to fetch current race for ${clantag}: ${raceRes.error.reason}`);
    }
    return { kind: 'apiError', error: raceRes.error };
  }
  const raceData = raceRes.data;
  const rrLogRes = await CR_API.getRiverRaceLog(clantag);
  if (!rrLogRes.ok) {
    logger.error(`[Race Refresh] Failed to fetch river race log for ${clantag}: ${rrLogRes.error.reason}`);
    return { kind: 'apiError', error: rrLogRes.error };
  }
  const rrLog = rrLogRes.data;

  const warDay = getWarDay(raceData);
  const warWeek = getWarWeek(raceData);
  const latest = (
    await pool.query<StoredRace>(
      `SELECT race_id, current_day, current_data, season_id, current_week, end_time
       FROM river_races WHERE clantag = $1 ORDER BY created_at DESC LIMIT 1`,
      [clantag],
    )
  ).rows[0];
  const seasonId = resolveSeasonId(clantag, detectSeasonId(rrLog, raceData), warWeek, latest);

  // 2. Work out whether a war day ended, from what is stored.
  const current = await pool.query<StoredRace>(
    `SELECT race_id, current_day, current_data, season_id, current_week, end_time
     FROM river_races
     WHERE clantag = $1 AND current_week = $2
       AND ((season_id = $3 AND $3 IS NOT NULL) OR (season_id IS NULL AND $3 IS NULL))`,
    [clantag, warWeek, seasonId],
  );
  const existing = current.rows[0];

  let rollover = false; // the stored race's day is over (sets its end_time), including training days
  let ending: EndingDay | null = null; // a war/colosseum day to snapshot and announce
  let previousRace: StoredRace | undefined;

  if (existing) {
    const old = existing.current_data;
    if (old && isNewWarDay(old, raceData) && !isDuplicateRollover(clantag, existing.end_time)) {
      rollover = true;
      if (isWarDayToEnd(old, existing.current_day)) {
        ending = { raceId: existing.race_id, raceData: old, seasonId, week: warWeek, day: existing.current_day };
      }
    }
  } else {
    logger.info(`[Race Refresh - ${clantag}] No race row for week=${warWeek}, season=${seasonId ?? 'null'}.`);
    previousRace = latest;
    if (
      previousRace?.current_data &&
      isWarDayToEnd(previousRace.current_data, previousRace.current_day) &&
      !isDuplicateRollover(clantag, previousRace.end_time)
    ) {
      ending = {
        raceId: previousRace.race_id,
        raceData: previousRace.current_data,
        seasonId: previousRace.season_id,
        week: previousRace.current_week,
        day: previousRace.current_day,
      };
    }
  }

  // A war day is announced at most once, however late a duplicate rollover shows up.
  if (ending && (await hasSnapshot(ending))) {
    logger.warn(`[Race Refresh - ${clantag}] Day ${ending.day} of race ${ending.raceId} already ended; not ending it again`);
    ending = null;
  }

  // 3. A day ended: fetch the member list and compute each guild's day now, still before writing.
  let endedGuilds: EndedDayForGuild[] = [];
  if (ending) {
    const clanRes = await CR_API.getClan(clantag);
    if (!clanRes.ok) {
      logger.error(`[Race Refresh - ${clantag}] Day ${ending.day} ended but the member list fetch failed; will retry`);
      return { kind: 'apiError', error: clanRes.error };
    }
    endedGuilds = await computeEndedDay(clantag, ending, clanRes.data);
  }

  // 4. Write the race, and the snapshots of an ended day, atomically.
  const db = await pool.connect();
  let raceId: number;
  let endTime: Date | null;
  try {
    await db.query('BEGIN');

    if (raceData.clan.clanScore != null) {
      await db.query(`UPDATE clans SET clan_trophies = $1 WHERE clantag = $2 AND clan_trophies IS DISTINCT FROM $1`, [
        raceData.clan.clanScore,
        clantag,
      ]);
    }

    const oppClans = raceData.clans
      .map((c) => ({ clantag: c.tag, clan_name: c.name }))
      .sort((a, b) => a.clantag.localeCompare(b.clantag));

    if (existing) {
      const updated = await db.query<{ end_time: Date | null }>(
        `UPDATE river_races
         SET current_data = $1, last_check = NOW(), race_state = $2, current_day = $3,
             season_id = $4, opponent_clans = $5 ${rollover ? ', end_time = NOW()' : ''}
         WHERE race_id = $6
         RETURNING end_time`,
        [JSON.stringify(raceData), raceData.periodType, warDay, seasonId, JSON.stringify(oppClans), existing.race_id],
      );
      raceId = existing.race_id;
      endTime = updated.rows[0].end_time;
    } else {
      if (ending) {
        await db.query(`UPDATE river_races SET end_time = NOW() WHERE race_id = $1`, [ending.raceId]);
      }
      const inserted = await db.query<{ race_id: number; end_time: Date | null }>(
        `INSERT INTO river_races
         (clan_name, clantag, race_state, current_day, current_week, season_id, current_data, opponent_clans, last_check, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())
         RETURNING race_id, end_time`,
        [
          raceData.clan.name,
          clantag,
          raceData.periodType,
          warDay,
          warWeek,
          seasonId,
          JSON.stringify(raceData),
          JSON.stringify(oppClans),
        ],
      );
      raceId = inserted.rows[0].race_id;
      endTime = inserted.rows[0].end_time;
      logger.info(`Created new race record for ${clantag} (race_id=${raceId})`);
    }

    if (ending) await saveSnapshots(db, ending, endedGuilds);

    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }

  if (rollover || ending) {
    logger.info(`[Race Refresh - ${clantag}] War day ended; now day ${warDay}, week ${warWeek}`);
  }

  await updateParticipantTracking(raceId, raceData.clan.participants, clantag);

  // 5. Announce the ended day once it is committed.
  if (ending) {
    await notifyWarDayEnded({ clantag, ...ending, guilds: endedGuilds });
  }

  return {
    kind: 'ok',
    race: {
      raceId,
      raceData,
      seasonId,
      periodType: periodTypeMap[raceData.periodType] || raceData.periodType,
      warDay,
      warWeek,
      endTime,
    },
  };
}

/**
 * Only a real war or colosseum day (1-4) can end. After day 4 the API can briefly serve the
 * same race with decks reset, stored as day -2; that is not a day to snapshot or announce.
 */
function isWarDayToEnd(raceData: CurrentRiverRace, day: number): boolean {
  return (raceData.periodType === 'warDay' || raceData.periodType === 'colosseum') && day >= 1 && day <= 4;
}

/**
 * The river race log can lag the live race: on the Monday after a colosseum the live race is
 * already the new season's week 1 while the log has not recorded the colosseum yet, so the log
 * still implies the old season. Matching on that would reuse the old season's week-1 row.
 * A week number going down from the clan's latest race means a new season, whatever the log says.
 */
function resolveSeasonId(
  clantag: string,
  fromLog: number | null,
  warWeek: number,
  latest: StoredRace | undefined,
): number | null {
  if (latest?.season_id != null && fromLog === latest.season_id && warWeek < latest.current_week) {
    logger.warn(
      `[Race Refresh - ${clantag}] Week went from ${latest.current_week} to ${warWeek} but the log still says season ${fromLog}; using season ${fromLog + 1}`,
    );
    return fromLog + 1;
  }
  return fromLog;
}

async function hasSnapshot(ending: EndingDay): Promise<boolean> {
  const res = await pool.query(`SELECT 1 FROM race_day_snapshots WHERE race_id = $1 AND race_day = $2 LIMIT 1`, [
    ending.raceId,
    ending.day,
  ]);
  return res.rows.length > 0;
}

function isDuplicateRollover(clantag: string, endTime: Date | null): boolean {
  if (!endTime) return false;
  const sinceEnd = Date.now() - new Date(endTime).getTime();
  if (sinceEnd < DUPLICATE_ROLLOVER_WINDOW_MS) {
    logger.warn(`[Race Refresh - ${clantag}] Rollover already processed ${Math.floor(sinceEnd / 1000)}s ago; skipping`);
    return true;
  }
  return false;
}

async function computeEndedDay(clantag: string, ending: EndingDay, clan: Clan): Promise<EndedDayForGuild[]> {
  const guilds = await pool.query<{ guild_id: string }>(`SELECT DISTINCT guild_id FROM clans WHERE clantag = $1`, [
    clantag,
  ]);
  return Promise.all(
    guilds.rows.map(async ({ guild_id: guildId }) => ({
      guildId,
      attacks: await buildRaceAttacks(guildId, ending.raceId, ending.raceData, ending.seasonId, ending.week, clan),
      stats: getRaceStats(guildId, ending.raceData),
    })),
  );
}

async function saveSnapshots(db: PoolClient, ending: EndingDay, guilds: EndedDayForGuild[]): Promise<void> {
  for (const { guildId, attacks, stats } of guilds) {
    if (!attacks || !stats) {
      logger.warn(`[Snapshot] Nothing to snapshot for race ${ending.raceId} day ${ending.day} in guild ${guildId}`);
      continue;
    }
    await db.query(
      `INSERT INTO race_day_snapshots (race_id, guild_id, race_day, snapshot_time, snapshot_data)
       VALUES ($1, $2, $3, NOW(), $4)
       ON CONFLICT (race_id, guild_id, race_day)
       DO UPDATE SET snapshot_time = NOW(), snapshot_data = EXCLUDED.snapshot_data`,
      [ending.raceId, guildId, ending.day, JSON.stringify(snapshotData(ending.raceData, attacks, stats))],
    );
  }
}

async function notifyWarDayEnded(event: WarDayEnded): Promise<void> {
  for (const handler of handlers) {
    try {
      await handler(event);
    } catch (error) {
      logger.error(`[Race Refresh - ${event.clantag}] War-day-ended handler failed:`, error);
    }
  }
}

/** The stored snapshot: the raw API data plus the pre-computed embed data /view-snapshot renders. */
function snapshotData(raceData: CurrentRiverRace, attacks: RaceAttacksData, stats: RaceStatsData) {
  // Group participants by attacks remaining (by attacks used once the boat is completed)
  const grouped = new Map<number, RaceAttacksData['participants']>();
  for (const p of attacks.participants) {
    const key = attacks.isBoatCompleted ? p.attacksUsedToday : p.attacksRemaining;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)!.push(p);
  }

  const groups = Array.from(grouped.entries())
    .sort((a, b) => b[0] - a[0])
    .map(([value, players]) => ({
      attacksRemaining: value, // attacks used when the boat is completed
      count: players.length,
      players: players
        .sort((a, b) => a.playerName.localeCompare(b.playerName))
        .map((player) => {
          const emojis: string[] = [];
          if (player.isSplitAttacker) emojis.push('☠️');
          if (player.hasAttackedElsewhere) emojis.push('🚫');
          if (player.isReplacementPlayer) emojis.push('⚠️');
          if (player.isAttackingLate || player.isPermanentAttackingLate) emojis.push('⏰');
          if (!player.isInClan) emojis.push('❌');
          return {
            name: player.playerName,
            emojis,
            clansAttackedIn:
              player.clansAttackedIn.length > 1 || player.hasAttackedElsewhere ? player.clansAttackedIn : undefined,
          };
        }),
    }));

  const legend: string[] = [];
  if (attacks.participants.some((p) => p.isSplitAttacker)) legend.push('☠️ Split Attacker');
  if (attacks.participants.some((p) => p.hasAttackedElsewhere)) legend.push('🚫 Do Not Attack');
  if (attacks.participants.some((p) => p.isReplacementPlayer)) legend.push('⚠️ Replace Me');
  if (attacks.participants.some((p) => p.isAttackingLate || p.isPermanentAttackingLate))
    legend.push('⏰ Attacking Late');
  if (attacks.participants.some((p) => !p.isInClan)) legend.push('❌ Left Clan');

  return {
    rawApiData: raceData,
    embedData: {
      attacks: {
        clanName: attacks.clanInfo.name,
        clantag: attacks.clanInfo.clantag,
        seasonId: attacks.seasonId,
        warWeek: attacks.warWeek,
        raceDay: attacks.raceDay,
        availableAttackers: attacks.availableAttackers,
        totalAttacksRemaining: attacks.totalAttacksRemaining,
        isBoatCompleted: attacks.isBoatCompleted,
        groups,
        legend,
      },
      race: { type: stats.type, day: stats.day, week: stats.week, clans: stats.clans },
    },
  };
}

/**
 * Whether a new war day has started, comparing the stored race data with fresh API data:
 * total decks used today dropped (daily reset), or the period index moved with no attacks yet.
 */
export function isNewWarDay(previous: CurrentRiverRace, next: CurrentRiverRace): boolean {
  const decksToday = (race: CurrentRiverRace) =>
    race.clans.reduce((sum, clan) => sum + clan.participants.reduce((s, p) => s + p.decksUsedToday, 0), 0);
  const oldAttacks = decksToday(previous);
  const newAttacks = decksToday(next);
  const detail =
    `Old: ${previous.periodType} (index: ${previous.periodIndex}, attacks: ${oldAttacks}) | ` +
    `New: ${next.periodType} (index: ${next.periodIndex}, attacks: ${newAttacks})`;

  if (newAttacks === oldAttacks) {
    if (next.periodIndex !== previous.periodIndex) {
      logger.info(`[Rollover Detected - ${next.clan.tag}] Reason: periodIndex changed | ${detail}`);
      return true;
    }
    return false;
  }
  if (newAttacks < oldAttacks) {
    logger.info(`[Rollover Detected - ${next.clan.tag}] Reason: attacks reset | ${detail}`);
    return true;
  }
  return false;
}
