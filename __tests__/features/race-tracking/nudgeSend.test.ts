import { jest } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { Client, TextChannel } from 'discord.js';
import { pool } from '../../../src/db.ts';
import { CR_API } from '../../../src/api/CR_API.ts';
import { sendNudge, type NudgeClan } from '../../../src/features/race-tracking/nudgeSend.ts';

// Uses the real test database (the global pool), spies on CR_API with recorded fixtures,
// and a hand-made Discord stub.

const GUILD_ID = '900000000000000001';
const CHANNEL_ID = '900000000000000002';
const CLANTAG = '#LUR8GG9U'; // war day, 800 fame, 7 members with attacks left

const FIXTURES = path.join(process.cwd(), 'src/api/fixtures');
const fixture = (endpoint: string) =>
  JSON.parse(fs.readFileSync(path.join(FIXTURES, endpoint, `${CLANTAG}.json`), 'utf-8'));

const apiDown = (tag: string) => ({ error: true as const, statusCode: 503, reason: 'Service unavailable', tag });

const clan: NudgeClan = {
  guild_id: GUILD_ID,
  clantag: CLANTAG,
  clan_name: 'Fixture Clan',
  race_nudge_channel_id: CHANNEL_ID,
  race_custom_nudge_message: null,
  nudge_method: 'interval',
  race_nudge_start_hour: 10,
  race_nudge_start_minute: 0,
  race_nudge_interval_hours: 3,
  race_nudge_hours_before_array: null,
};

type Race = ReturnType<typeof fixture>;

function mockApi(edit: (race: Race) => void = () => {}) {
  const race = fixture('getCurrentRiverRace');
  edit(race);
  jest.spyOn(CR_API, 'getCurrentRiverRace').mockResolvedValue(race);
  jest.spyOn(CR_API, 'getRiverRaceLog').mockResolvedValue(fixture('getRiverRaceLog'));
  jest.spyOn(CR_API, 'getClan').mockResolvedValue(fixture('getClan'));
}

/** A Discord client whose nudge channel records sends and deletes in order. */
function fakeDiscord({ channelExists = true } = {}) {
  const events: string[] = [];
  let nextId = 1;
  const guild = {
    id: GUILD_ID,
    channels: { fetch: async () => channel },
    members: { fetch: async () => ({}) },
  };
  const channel = Object.create(TextChannel.prototype) as TextChannel;
  Object.defineProperties(channel, {
    id: { value: CHANNEL_ID },
    guild: { value: guild },
    send: {
      value: jest.fn(async (payload: unknown) => {
        const id = `msg-${nextId++}`;
        events.push(`send:${id}`);
        sent.push(payload);
        return { id };
      }),
    },
    messages: {
      value: {
        fetch: async (id: string) => ({
          delete: async () => {
            events.push(`delete:${id}`);
          },
        }),
      },
    },
    permissionsFor: { value: () => ({ has: () => true }) },
  });
  const sent: unknown[] = [];
  const client = {
    user: { id: 'bot-user' },
    channels: {
      fetch: async () => {
        if (!channelExists) throw Object.assign(new Error('Unknown Channel'), { code: 10003 });
        return channel;
      },
    },
  } as unknown as Client;
  return { client, events, sent };
}

async function nudgeRows() {
  const res = await pool.query(`SELECT nudge_type, message, message_id FROM race_nudges ORDER BY nudge_time`);
  return res.rows;
}

beforeEach(async () => {
  const tables = await pool.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'pgmigrations'`,
  );
  await pool.query(`TRUNCATE ${tables.rows.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
  await pool.query(`INSERT INTO guilds (guild_id, in_guild, joined_at) VALUES ($1, true, NOW())`, [GUILD_ID]);
  await pool.query(
    `INSERT INTO clans (guild_id, clantag, clan_name, clan_trophies, nudge_method, race_nudge_channel_id,
                        race_nudge_start_hour, race_nudge_start_minute, race_nudge_interval_hours)
     VALUES ($1, $2, 'Fixture Clan', 0, 'interval', $3, 10, 0, 3)`,
    [GUILD_ID, CLANTAG, CHANNEL_ID],
  );
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('sendNudge', () => {
  it('posts and tracks a manual nudge', async () => {
    mockApi();
    const { client, sent } = fakeDiscord();

    const result = await sendNudge(client, clan, { kind: 'manual', senderId: 'staff-1' });

    expect(result).toEqual({ kind: 'sent', messageId: 'msg-1' });
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0])).toContain('<@staff-1>');
    expect(await nudgeRows()).toEqual([expect.objectContaining({ nudge_type: 'manual', message_id: 'msg-1' })]);
  });

  it('posts the new automatic nudge before deleting the previous one', async () => {
    mockApi();
    const { client, events } = fakeDiscord();

    await sendNudge(client, clan, { kind: 'automatic', index: 1 });
    const second = await sendNudge(client, clan, { kind: 'automatic', index: 2 });

    expect(second).toEqual({ kind: 'sent', messageId: 'msg-2' });
    expect(events).toEqual(['send:msg-1', 'send:msg-2', 'delete:msg-1']);
  });

  it('does not delete anything for a manual nudge', async () => {
    mockApi();
    const { client, events } = fakeDiscord();

    await sendNudge(client, clan, { kind: 'automatic', index: 1 });
    await sendNudge(client, clan, { kind: 'manual', senderId: 'staff-1' });

    expect(events).toEqual(['send:msg-1', 'send:msg-2']);
  });

  it('posts a completion message when everyone has attacked', async () => {
    mockApi((race) => {
      for (const p of race.clan.participants) p.decksUsedToday = 4;
    });
    const { client, sent } = fakeDiscord();

    const result = await sendNudge(client, clan, { kind: 'manual', senderId: 'staff-1' });

    expect(result).toEqual({ kind: 'allDone', messageId: 'msg-1' });
    expect(sent).toEqual([{ content: '✅ All players have completed their attacks for Fixture Clan!' }]);
  });

  it('returns trainingDay without posting', async () => {
    mockApi((race) => {
      race.periodType = 'training';
    });
    const { client, events } = fakeDiscord();

    expect(await sendNudge(client, clan, { kind: 'automatic', index: 1 })).toEqual({ kind: 'trainingDay' });
    expect(events).toEqual([]);
    expect(await nudgeRows()).toEqual([]);
  });

  it('returns pastFinishLine once the boat is completed on a war day', async () => {
    mockApi((race) => {
      race.clan.fame = 10000;
    });
    const { client, events } = fakeDiscord();

    expect(await sendNudge(client, clan, { kind: 'manual', senderId: 'staff-1' })).toEqual({
      kind: 'pastFinishLine',
    });
    expect(events).toEqual([]);
  });

  it('returns apiUnavailable when the race refresh fails', async () => {
    mockApi();
    jest.spyOn(CR_API, 'getCurrentRiverRace').mockResolvedValue(apiDown(CLANTAG));
    const { client, events } = fakeDiscord();

    expect(await sendNudge(client, clan, { kind: 'automatic', index: 1 })).toEqual({ kind: 'apiUnavailable' });
    expect(events).toEqual([]);
  });

  // Regression: this used to post "All players have completed their attacks!" and record it as a nudge,
  // which then also suppressed the next automatic nudge through the dedupe window.
  it('returns apiUnavailable, not allDone, when the clan member list fetch fails', async () => {
    mockApi();
    jest.spyOn(CR_API, 'getClan').mockResolvedValue(apiDown(CLANTAG));
    const { client, events } = fakeDiscord();

    expect(await sendNudge(client, clan, { kind: 'automatic', index: 1 })).toEqual({ kind: 'apiUnavailable' });
    expect(events).toEqual([]);
    expect(await nudgeRows()).toEqual([]);
  });

  // Regression: a missing channel used to be logged and swallowed, so /nudge replied "✅ Nudge sent".
  it('returns channelMissing when the nudge channel cannot be fetched', async () => {
    mockApi();
    const { client } = fakeDiscord({ channelExists: false });

    expect(await sendNudge(client, clan, { kind: 'manual', senderId: 'staff-1' })).toEqual({
      kind: 'channelMissing',
      channelId: CHANNEL_ID,
    });
  });
});
