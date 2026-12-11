import { jest } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { pool } from '../../../src/db.ts';
import { CR_API } from '../../../src/api/CR_API.ts';
import { refreshRace, onWarDayEnded, type WarDayEnded } from '../../../src/features/race-tracking/raceTracker.ts';
import { resetDB } from '../../helpers/dbReset';

// Real test database, CR_API spied with recorded fixtures (#LUR8GG9U is on war day 3).

const GUILD_ID = '900000000000000001';
const CLANTAG = '#LUR8GG9U';

const FIXTURES = path.join(process.cwd(), 'src/api/fixtures');
const fixture = (endpoint: string) =>
  JSON.parse(fs.readFileSync(path.join(FIXTURES, endpoint, `${CLANTAG}.json`), 'utf-8'));

type Race = ReturnType<typeof fixture>;
const ok = <T>(data: T) => ({ ok: true as const, data });
const apiDown = {
  ok: false as const,
  error: { kind: 'unavailable' as const, entity: 'clan' as const, reason: 'HTTP 503', tag: CLANTAG },
};

/** The same race on the next war day: decks reset, period index moved on. */
function nextDay(race: Race): Race {
  const next = structuredClone(race);
  next.periodIndex += 1;
  for (const clan of next.clans) for (const p of clan.participants) p.decksUsedToday = 0;
  next.clan.participants = next.clans.find((c: { tag: string }) => c.tag === CLANTAG).participants;
  return next;
}

/** Training day of the following week. */
function nextWeek(race: Race): Race {
  const next = nextDay(race);
  next.sectionIndex += 1;
  next.periodType = 'training';
  return next;
}

/** The race at a given week and day. War/colosseum days are 1-4; training days are negative. */
function raceAt(race: Race, { week, type, day }: { week: number; type: string; day: number }): Race {
  const next = structuredClone(race);
  next.sectionIndex = week - 1;
  next.periodType = type;
  next.periodIndex = 7 * (week - 1) + (type === 'training' ? -day - 1 : day + 2);
  return next;
}

/** A river race log whose latest finished race is `seasonId`, logged just now. */
function logFor(seasonId: number, { colosseum = false } = {}) {
  const log = fixture('getRiverRaceLog');
  log.items[0].seasonId = seasonId;
  log.items[0].createdDate = new Date().toISOString().replace(/[-:]/g, '');
  log.items[0].standings.forEach((s: { trophyChange: number }, i: number) => {
    s.trophyChange = colosseum ? 100 - i * 20 : 20 - i * 10; // colosseum: several clans gain 20+
  });
  return log;
}

/** Make recorded rollovers look older than the 15-minute duplicate window. */
async function ageRollovers(minutes: number) {
  await pool.query(`UPDATE river_races SET end_time = end_time - make_interval(mins => $1) WHERE end_time IS NOT NULL`, [
    minutes,
  ]);
}

let currentRace: Race;
let clanResult: unknown;
let events: WarDayEnded[];
let unsubscribe: () => void;

beforeEach(async () => {
  await resetDB(pool);
  await pool.query(`INSERT INTO guilds (guild_id, in_guild, joined_at) VALUES ($1, true, NOW())`, [GUILD_ID]);
  await pool.query(`INSERT INTO clans (guild_id, clantag, clan_name, clan_trophies) VALUES ($1, $2, 'Fixture Clan', 0)`, [
    GUILD_ID,
    CLANTAG,
  ]);

  currentRace = fixture('getCurrentRiverRace');
  clanResult = ok(fixture('getClan'));
  jest.spyOn(CR_API, 'getCurrentRiverRace').mockImplementation(async () => ok(structuredClone(currentRace)));
  jest.spyOn(CR_API, 'getRiverRaceLog').mockResolvedValue(ok(fixture('getRiverRaceLog')));
  jest.spyOn(CR_API, 'getClan').mockImplementation(async () => clanResult as never);

  events = [];
  unsubscribe = onWarDayEnded(async (e) => {
    events.push(e);
  });
});

afterEach(() => {
  unsubscribe();
  jest.restoreAllMocks();
});

async function races() {
  return (
    await pool.query(
      `SELECT race_id, season_id, current_day, current_week, end_time, current_data->>'periodIndex' AS period_index
       FROM river_races ORDER BY race_id`,
    )
  ).rows;
}

async function snapshots() {
  return (await pool.query(`SELECT race_id, guild_id, race_day FROM race_day_snapshots ORDER BY race_id`)).rows;
}

describe('refreshRace', () => {
  it('creates the race on first refresh without ending a day', async () => {
    const result = await refreshRace(CLANTAG);

    expect(result.kind).toBe('ok');
    expect(await races()).toEqual([expect.objectContaining({ current_day: 3, end_time: null })]);
    expect(events).toEqual([]);
  });

  it('does not end the day when attacks only go up', async () => {
    await refreshRace(CLANTAG);
    currentRace.clan.participants[0].decksUsedToday += 1;
    currentRace.clans[0].participants[0].decksUsedToday += 1;

    await refreshRace(CLANTAG);

    expect(events).toEqual([]);
    expect(await snapshots()).toEqual([]);
  });

  it('snapshots and announces the finished day when a new war day starts', async () => {
    await refreshRace(CLANTAG);
    const [race] = await races();
    currentRace = nextDay(currentRace);

    const result = await refreshRace(CLANTAG);

    expect(result.kind).toBe('ok');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ clantag: CLANTAG, raceId: race.race_id, day: 3 });
    expect(events[0].guilds).toEqual([expect.objectContaining({ guildId: GUILD_ID, attacks: expect.anything() })]);
    expect(await snapshots()).toEqual([{ race_id: race.race_id, guild_id: GUILD_ID, race_day: 3 }]);
    expect(await races()).toEqual([expect.objectContaining({ current_day: 4, end_time: expect.any(Date) })]);
  });

  // Regression: the snapshot used to be lost, and the stored day overwritten, when this fetch failed.
  it('writes nothing and retries the rollover when the member list fetch fails', async () => {
    await refreshRace(CLANTAG);
    const before = await races();
    currentRace = nextDay(currentRace);
    clanResult = apiDown;

    expect(await refreshRace(CLANTAG)).toEqual({ kind: 'apiError', error: apiDown.error });
    expect(await races()).toEqual(before);
    expect(await snapshots()).toEqual([]);
    expect(events).toEqual([]);

    clanResult = ok(fixture('getClan'));
    expect((await refreshRace(CLANTAG)).kind).toBe('ok');
    expect(events).toHaveLength(1);
    expect(await snapshots()).toHaveLength(1);
  });

  it('returns apiError and writes nothing when the race fetch fails', async () => {
    jest.spyOn(CR_API, 'getCurrentRiverRace').mockResolvedValue(apiDown);

    expect(await refreshRace(CLANTAG)).toEqual({ kind: 'apiError', error: apiDown.error });
    expect(await races()).toEqual([]);
  });

  it('ignores the same rollover seen again within 15 minutes (API flapping)', async () => {
    await refreshRace(CLANTAG);
    const oldDay = currentRace;
    currentRace = nextDay(oldDay);
    await refreshRace(CLANTAG); // rollover
    currentRace = oldDay;
    await refreshRace(CLANTAG); // API briefly serves the old day again
    currentRace = nextDay(oldDay);
    await refreshRace(CLANTAG); // looks like a rollover again

    expect(events).toHaveLength(1);
  });

  it('finalizes the previous race when a new week begins', async () => {
    await refreshRace(CLANTAG);
    const [previous] = await races();
    currentRace = nextWeek(currentRace);

    await refreshRace(CLANTAG);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ raceId: previous.race_id, day: 3 });
    const rows = await races();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(expect.objectContaining({ race_id: previous.race_id, end_time: expect.any(Date) }));
    expect(await snapshots()).toEqual([{ race_id: previous.race_id, guild_id: GUILD_ID, race_day: 3 }]);
  });

  it('does not snapshot or announce the end of a training day', async () => {
    currentRace.periodType = 'training';
    await refreshRace(CLANTAG);
    currentRace = nextDay(currentRace);
    currentRace.periodType = 'warDay';

    await refreshRace(CLANTAG);

    expect(events).toEqual([]);
    expect(await snapshots()).toEqual([]);
    expect(await races()).toEqual([expect.objectContaining({ end_time: expect.any(Date) })]);
  });

  // Regression (colosseum -> Monday double post): the live race is already the new season's week 1
  // while the log still implies the old season, which used to match the old season's week-1 row.
  it('does not reuse an old week-1 race when the log lags behind a new season', async () => {
    let log = logFor(100);
    jest.spyOn(CR_API, 'getRiverRaceLog').mockImplementation(async () => ok(structuredClone(log)));
    currentRace = raceAt(currentRace, { week: 1, type: 'warDay', day: 4 });
    await refreshRace(CLANTAG);
    currentRace = raceAt(currentRace, { week: 4, type: 'colosseum', day: 4 });
    await refreshRace(CLANTAG);
    await ageRollovers(30 * 24 * 60);
    const [weekOne, colosseum] = await races();
    events = [];

    currentRace = raceAt(nextDay(currentRace), { week: 1, type: 'training', day: -1 }); // Monday, log not updated
    await refreshRace(CLANTAG);
    log = logFor(100, { colosseum: true }); // log catches up
    await refreshRace(CLANTAG);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ raceId: colosseum.race_id, day: 4 });
    const rows = await races();
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual(weekOne);
    expect(rows[2]).toMatchObject({ season_id: 101, current_week: 1 });
  });

  // Regression (colosseum -> Monday double post): after day 4 the API can serve the same race with decks
  // reset (stored as day -2), which used to be announced again as a day with every attack left.
  it('does not announce the in-between payload after the last colosseum day', async () => {
    let log = logFor(100);
    jest.spyOn(CR_API, 'getRiverRaceLog').mockImplementation(async () => ok(structuredClone(log)));
    currentRace = raceAt(currentRace, { week: 4, type: 'colosseum', day: 4 });
    await refreshRace(CLANTAG);
    currentRace = nextDay(currentRace); // same colosseum, decks reset
    await refreshRace(CLANTAG);
    expect(events).toHaveLength(1);
    await ageRollovers(20);

    log = logFor(100, { colosseum: true });
    currentRace = raceAt(currentRace, { week: 1, type: 'training', day: -1 });
    await refreshRace(CLANTAG);

    expect(events).toHaveLength(1);
  });

  it('never announces the same day twice, even after the duplicate window', async () => {
    await refreshRace(CLANTAG);
    const dayThree = currentRace;
    currentRace = nextDay(dayThree);
    await refreshRace(CLANTAG);
    await ageRollovers(20);
    currentRace = dayThree; // API serves the finished day again
    await refreshRace(CLANTAG);
    currentRace = nextDay(dayThree);
    await refreshRace(CLANTAG);

    expect(events).toHaveLength(1);
  });

  it('keeps going when a war-day-ended handler throws', async () => {
    const failing = onWarDayEnded(async () => {
      throw new Error('Discord is down');
    });
    try {
      await refreshRace(CLANTAG);
      currentRace = nextDay(currentRace);

      expect((await refreshRace(CLANTAG)).kind).toBe('ok');
      expect(events).toHaveLength(1);
    } finally {
      failing();
    }
  });
});
