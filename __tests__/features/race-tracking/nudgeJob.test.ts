import { jest } from '@jest/globals';
import { Client, TextChannel } from 'discord.js';
import { pool } from '../../../src/db.ts';
import { resetDB } from '../../helpers/dbReset';
import { CR_API } from '../../../src/api/CR_API.ts';
import { runNudgeTick } from '../../../src/features/race-tracking/nudgeJob.ts';
import type { JobContext, RetryOptions, RetryAttemptResult } from '../../../src/infrastructure/scheduler/scheduleJob.ts';

// Uses the real test database. The CR API is down throughout, so every send returns apiUnavailable;
// these tests cover how the nudge tick hands that to the scheduler's retry.

const GUILD_ID = '900000000000000001';
const NUDGE_CHANNEL_ID = '900000000000000002';
const STAFF_CHANNEL_ID = '900000000000000003';
const CLANTAG = '#LUR8GG9U';
/** Nudge 1 of the clan's interval schedule (start 10:00, every 3h). */
const NUDGE_1_AT = new Date('2026-12-10T10:00:00Z');

const apiDown = (tag: string) => ({
  ok: false as const,
  error: { kind: 'unavailable' as const, entity: 'clan' as const, reason: 'HTTP 503', tag },
});

/** A JobContext that runs the first attempt inline and records the retry options instead of using timers. */
function recordingCtx() {
  const retries: { options: RetryOptions; first: RetryAttemptResult }[] = [];
  const ctx: JobContext = {
    async retryWithBackoff(options) {
      retries.push({ options, first: await options.attempt(0) });
    },
  };
  return { ctx, retries };
}

function fakeDiscord() {
  const sent: { channelId: string; payload: unknown }[] = [];
  const channelFor = (id: string) => {
    const channel = Object.create(TextChannel.prototype) as TextChannel;
    Object.defineProperties(channel, {
      id: { value: id },
      messages: { value: {} }, // isTextBased() checks for this
      send: {
        value: async (payload: unknown) => {
          sent.push({ channelId: id, payload });
          return { id: 'msg' };
        },
      },
    });
    return channel;
  };
  const client = { channels: { fetch: async (id: string) => channelFor(id) } } as unknown as Client;
  return { client, sent };
}

let raceId: number;

beforeEach(async () => {
  await resetDB(pool);
  await pool.query(`INSERT INTO guilds (guild_id, in_guild, joined_at) VALUES ($1, true, NOW())`, [GUILD_ID]);
  await pool.query(
    `INSERT INTO clans (guild_id, clantag, clan_name, clan_trophies, staff_channel_id, nudge_method, race_nudge_channel_id,
                        race_nudge_start_hour, race_nudge_start_minute, race_nudge_interval_hours)
     VALUES ($1, $2, 'Fixture Clan', 0, $3, 'interval', $4, 10, 0, 3)`,
    [GUILD_ID, CLANTAG, STAFF_CHANNEL_ID, NUDGE_CHANNEL_ID],
  );
  const race = await pool.query<{ race_id: number }>(
    `INSERT INTO river_races (clan_name, clantag, current_week, current_day, race_state)
     VALUES ('Fixture Clan', $1, 1, 1, 'warDay') RETURNING race_id`,
    [CLANTAG],
  );
  raceId = race.rows[0].race_id;
  jest.spyOn(CR_API, 'getCurrentRiverRace').mockResolvedValue(apiDown(CLANTAG));
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('runNudgeTick', () => {
  it('does nothing when no nudge is due this minute', async () => {
    const { ctx, retries } = recordingCtx();
    const { client } = fakeDiscord();

    await runNudgeTick(client, ctx, new Date('2026-12-10T10:01:00Z'));

    expect(retries).toEqual([]);
  });

  it('asks the scheduler to retry a due nudge when the CR API is down', async () => {
    const { ctx, retries } = recordingCtx();
    const { client } = fakeDiscord();

    await runNudgeTick(client, ctx, NUDGE_1_AT);

    expect(retries).toHaveLength(1);
    expect(retries[0].first).toBe('retry');
    expect(retries[0].options.delaysMs).toEqual([30_000, 60_000, 120_000, 240_000]);
  });

  it('drops a retry if a nudge went out while it was waiting', async () => {
    const { ctx, retries } = recordingCtx();
    const { client } = fakeDiscord();
    await runNudgeTick(client, ctx, NUDGE_1_AT);
    const callsBefore = jest.mocked(CR_API.getCurrentRiverRace).mock.calls.length;

    await pool.query(
      `INSERT INTO race_nudges (race_id, message_id, clantag, race_week, race_day, nudge_type)
       VALUES ($1, 'manual-msg', $2, 1, 1, 'manual')`,
      [raceId, CLANTAG],
    );

    expect(await retries[0].options.attempt(1)).toBe('done');
    expect(jest.mocked(CR_API.getCurrentRiverRace).mock.calls.length).toBe(callsBefore);
  });

  it('keeps retrying while no nudge has gone out', async () => {
    const { ctx, retries } = recordingCtx();
    const { client } = fakeDiscord();
    await runNudgeTick(client, ctx, NUDGE_1_AT);

    expect(await retries[0].options.attempt(1)).toBe('retry');
  });

  it('tells staff when it gives up', async () => {
    const { ctx, retries } = recordingCtx();
    const { client, sent } = fakeDiscord();
    await runNudgeTick(client, ctx, NUDGE_1_AT);

    await retries[0].options.onGiveUp?.();

    expect(sent).toEqual([
      {
        channelId: STAFF_CHANNEL_ID,
        payload: { content: expect.stringContaining('**Scheduled nudge failed** for Fixture Clan (10:00:00 UTC)') },
      },
    ]);
  });

  it('skips a due nudge and tells staff when one was sent recently, without trying to send', async () => {
    await pool.query(
      `INSERT INTO race_nudges (race_id, message_id, clantag, race_week, race_day, nudge_type)
       VALUES ($1, 'manual-msg', $2, 1, 1, 'manual')`,
      [raceId, CLANTAG],
    );
    const { ctx, retries } = recordingCtx();
    const { client, sent } = fakeDiscord();

    await runNudgeTick(client, ctx, NUDGE_1_AT);

    expect(retries).toEqual([]);
    expect(sent).toEqual([
      { channelId: STAFF_CHANNEL_ID, payload: { content: expect.stringContaining('Scheduled nudge skipped') } },
    ]);
  });
});
