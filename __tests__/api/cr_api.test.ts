import { jest } from '@jest/globals';
import { CR_API, normalizeTag, useClashTransport, isClashApiError } from '../../src/api/CR_API.ts';
import { createFixtureTransport } from '../../src/api/fixtureTransport.ts';
import { httpTransport } from '../../src/api/httpTransport.ts';
import type { ClashTransport } from '../../src/api/clashTransport.ts';
import { clashApiErrorEmbed } from '../../src/utils/clashApiErrorEmbed.ts';

describe('normalize tags', () => {
  const normalized = '#P9J292JCL';

  test.each(['p9 j2 92 jcl', ' #p9j292jcl', '#P9J292JCL ', ' #P9J2 92JCL ', ' P9J2 92JCL '])(
    'normalizes "%s to "#P9J292JCL"',
    (input) => {
      expect(normalizeTag(input)).toBe(normalized);
    },
  );
});

describe('CR_API over a transport', () => {
  let previous: ClashTransport;
  afterEach(() => {
    if (previous) useClashTransport(previous);
  });
  const use = (t: ClashTransport) => (previous = useClashTransport(t));

  it('validates fixture data and returns it', async () => {
    use(createFixtureTransport());
    const player = await CR_API.getPlayer('8jjj0ylj'); // normalized before lookup
    expect(isClashApiError(player)).toBe(false);
    expect(player).toMatchObject({ tag: '#8JJJ0YLJ', name: expect.any(String) });
  });

  it('returns notFound for a tag with no fixture', async () => {
    use(createFixtureTransport());
    expect(await CR_API.getClan('#NOPE')).toEqual({
      error: true,
      kind: 'notFound',
      entity: 'clan',
      tag: '#N0PE',
      reason: expect.any(String),
    });
  });

  it('returns a schema error when the data does not match', async () => {
    use({ get: async () => ({ ok: true, data: { tag: '#X' } }) });
    const result = await CR_API.getCurrentRiverRace('#X');
    expect(result).toMatchObject({ error: true, kind: 'schema', entity: 'clan', tag: '#X' });
  });

  it('passes transport failures through with their kind', async () => {
    use({ get: async () => ({ ok: false, kind: 'unavailable', reason: 'HTTP 503' }) });
    expect(await CR_API.getBattleLog('#X')).toMatchObject({ error: true, kind: 'unavailable', entity: 'player' });
  });

  it('keeps a clan whose member list has an entry without a name', async () => {
    const fixtures = createFixtureTransport();
    use({
      get: async (endpoint, tag) => {
        const res = await fixtures.get(endpoint, '#9U82JJ0Y');
        if (!res.ok) return res;
        const data = res.data as { memberList: unknown[] };
        return { ok: true, data: { ...data, memberList: [...data.memberList, { tag }] } };
      },
    });
    const clan = await CR_API.getClan('#9U82JJ0Y');
    expect(isClashApiError(clan)).toBe(false);
  });
});

describe('clashApiErrorEmbed', () => {
  it('names the tag for notFound', () => {
    const embed = clashApiErrorEmbed({ error: true, kind: 'notFound', entity: 'player', tag: '#ABC', reason: 'x' });
    expect(embed.data.description).toBe('❌ This player tag **#ABC** does not exist.');
  });

  it('does not mention anyone for schema errors', () => {
    const embed = clashApiErrorEmbed({ error: true, kind: 'schema', entity: 'clan', tag: '#ABC', reason: 'x' });
    expect(embed.data.description).not.toMatch(/<@/);
  });
});

// Contract test against the live API: catches schema drift. Opt in with CR_API_LIVE_TESTS=1.
const live = process.env.CR_API_LIVE_TESTS === '1' ? describe : describe.skip;
live('live Clash API (CR_API_LIVE_TESTS=1)', () => {
  jest.setTimeout(60_000);
  let previous: ClashTransport;
  beforeAll(() => {
    previous = useClashTransport(httpTransport);
  });
  afterAll(() => {
    useClashTransport(previous);
  });

  test('getPlayer parses a real player', async () => {
    expect(await CR_API.getPlayer('P9J292JCL')).toMatchObject({ tag: '#P9J292JCL' });
  });

  test('getPlayer reports a missing player as notFound', async () => {
    expect(await CR_API.getPlayer('P9J2492JCL')).toMatchObject({ kind: 'notFound' });
  });

  test('getClan parses a real clan', async () => {
    expect(await CR_API.getClan('9U82JJ0Y')).toMatchObject({ tag: '#9U82JJ0Y' });
  });

  test('getCurrentRiverRace and getRiverRaceLog parse', async () => {
    expect(isClashApiError(await CR_API.getCurrentRiverRace('9U82JJ0Y'))).toBe(false);
    expect(isClashApiError(await CR_API.getRiverRaceLog('9U82JJ0Y'))).toBe(false);
  });
});
