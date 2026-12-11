import { jest } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { pool } from '../../../src/db.ts';
import { CR_API } from '../../../src/api/CR_API.ts';
import { refreshAllRaces, resetNoRaceBackoff } from '../../../src/features/race-tracking/raceRefreshJob.ts';
import { resetDB } from '../../helpers/dbReset';

// Real test database, CR_API spied. #GGC0QRR0 stands for a linked clan with no river race (404).

const GUILD_ID = '900000000000000001';
const RACING = '#LUR8GG9U';
const NO_RACE = '#GGC0QRR0';

const FIXTURES = path.join(process.cwd(), 'src/api/fixtures');
const fixture = (endpoint: string) =>
  JSON.parse(fs.readFileSync(path.join(FIXTURES, endpoint, `${RACING}.json`), 'utf-8'));
const ok = <T>(data: T) => ({ ok: true as const, data });
const notFound = (tag: string) => ({
  ok: false as const,
  error: { kind: 'notFound' as const, entity: 'clan' as const, reason: 'HTTP 404', tag },
});

const MINUTE = 60_000;
let noRaceHasRace: boolean;

function raceCalls(tag: string): number {
  return jest.mocked(CR_API.getCurrentRiverRace).mock.calls.filter(([t]) => t === tag).length;
}

beforeEach(async () => {
  await resetDB(pool);
  resetNoRaceBackoff();
  noRaceHasRace = false;
  await pool.query(`INSERT INTO guilds (guild_id, in_guild, joined_at) VALUES ($1, true, NOW())`, [GUILD_ID]);
  for (const [tag, name] of [
    [RACING, 'Racing Clan'],
    [NO_RACE, 'Tiny Clan'],
  ]) {
    await pool.query(`INSERT INTO clans (guild_id, clantag, clan_name, clan_trophies) VALUES ($1, $2, $3, 0)`, [
      GUILD_ID,
      tag,
      name,
    ]);
  }

  jest.spyOn(CR_API, 'getCurrentRiverRace').mockImplementation(async (tag: string) => {
    if (tag === NO_RACE && !noRaceHasRace) return notFound(tag);
    return ok(fixture('getCurrentRiverRace'));
  });
  jest.spyOn(CR_API, 'getRiverRaceLog').mockResolvedValue(ok(fixture('getRiverRaceLog')));
  jest.spyOn(CR_API, 'getClan').mockResolvedValue(ok(fixture('getClan')));
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('refreshAllRaces', () => {
  it('rechecks a clan with no river race hourly instead of every minute', async () => {
    const start = Date.now();
    await refreshAllRaces(new Date(start));
    expect(raceCalls(NO_RACE)).toBe(1);

    for (let m = 1; m < 60; m++) await refreshAllRaces(new Date(start + m * MINUTE));
    expect(raceCalls(NO_RACE)).toBe(1);

    await refreshAllRaces(new Date(start + 60 * MINUTE));
    expect(raceCalls(NO_RACE)).toBe(2);
  });

  it('keeps refreshing other clans every minute', async () => {
    const start = Date.now();
    for (let m = 0; m < 3; m++) await refreshAllRaces(new Date(start + m * MINUTE));
    expect(raceCalls(RACING)).toBe(3);
  });

  it('goes back to every minute once the clan has a race', async () => {
    const start = Date.now();
    await refreshAllRaces(new Date(start));
    noRaceHasRace = true;

    await refreshAllRaces(new Date(start + 60 * MINUTE));
    await refreshAllRaces(new Date(start + 61 * MINUTE));
    expect(raceCalls(NO_RACE)).toBe(3);
  });
});
