import 'dotenv-flow/config';
import z from 'zod';
import logger from '../logger.js';
import { isDev } from '../utils/env.js';
import type { ClashEndpoint, ClashTransport, TransportErrorKind } from './clashTransport.js';
import { httpTransport } from './httpTransport.js';
import { createFixtureTransport, DEFAULT_FIXTURE_DIR } from './fixtureTransport.js';

export function normalizeTag(rawTag: string): string {
  const tag = rawTag.trim().toUpperCase().replace(/O/gi, '0').replace(/\s+/g, '');
  if (tag.length === 0) {
    return '';
  }
  return tag.startsWith('#') ? tag : `#${tag}`;
}

export function royaleApiLink(name: string, tag: string): string {
  const stripped = tag.startsWith('#') ? tag.substring(1) : tag;
  return `[${name}](<https://royaleapi.com/player/${stripped}>)`;
}

/** Why a Clash API call failed. Map it to a user-facing message with clashApiErrorEmbed (utils). */
export type ClashApiErrorKind = TransportErrorKind | 'schema';

export type ClashApiError = {
  error: true;
  kind: ClashApiErrorKind;
  entity: 'player' | 'clan';
  /** Normalized tag that was requested. */
  tag: string;
  /** For logs. */
  reason: string;
};

export function isClashApiError(obj: unknown): obj is ClashApiError {
  return typeof obj === 'object' && obj !== null && (obj as { error?: unknown }).error === true && 'kind' in obj;
}

// --- Transport ---

function defaultTransport(): ClashTransport {
  if (isDev && process.env.MOCK_API_DATA === 'true') {
    return createFixtureTransport({ dir: process.env.API_LOG_DIR || DEFAULT_FIXTURE_DIR, fallback: httpTransport });
  }
  return httpTransport;
}

let transport: ClashTransport = defaultTransport();

/** Swap the transport (tests). Returns the previous one so it can be restored. */
export function useClashTransport(next: ClashTransport): ClashTransport {
  const previous = transport;
  transport = next;
  return previous;
}

/** Fetch one endpoint through the current transport and validate it against `schema`. */
async function fetchValidated<T>(
  endpoint: ClashEndpoint,
  entity: 'player' | 'clan',
  tag: string,
  schema: z.ZodType<T>,
  prepare: (raw: unknown) => unknown = (raw) => raw,
): Promise<T | ClashApiError> {
  const res = await transport.get(endpoint, tag);
  if (!res.ok) return { error: true, kind: res.kind, entity, tag, reason: res.reason };

  const parsed = schema.safeParse(prepare(res.data));
  if (!parsed.success) {
    logger.error(`[CR API] ${endpoint} ${tag} returned data that failed validation:`, parsed.error.issues);
    return { error: true, kind: 'schema', entity, tag, reason: `Invalid ${endpoint} structure` };
  }
  return parsed.data;
}

const PlayerSchema = z.looseObject({
  tag: z.string(),
  name: z.string(),
  clan: z
    .object({
      tag: z.string(),
      name: z.string(),
      badgeId: z.number(),
    })
    .optional(),
  expLevel: z.number(),
  badges: z.array(z.object({}).loose()),
});

export type Player = z.infer<typeof PlayerSchema>;
export type PlayerResult = Player | ClashApiError;
export async function getPlayer(playertag: string): Promise<PlayerResult> {
  return fetchValidated('getPlayer', 'player', normalizeTag(playertag), PlayerSchema);
}

const BattlePlayerSchema = z
  .object({
    tag: z.string(),
    name: z.string(),
    clan: z
      .object({
        tag: z.string().optional(),
        name: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough(); // Allow all other fields

const BattleSchema = z
  .object({
    type: z.string(),
    battleTime: z.string(),
    gameMode: z
      .object({
        name: z.string(),
      })
      .passthrough(),
    team: z.array(BattlePlayerSchema).optional(),
    opponent: z.array(BattlePlayerSchema).optional(),
  })
  .passthrough(); // Allow any extra fields

const BattleLogSchema = z.array(BattleSchema);

type Battle = z.infer<typeof BattleSchema>;
type BattleResult = Battle[] | ClashApiError;

export async function getBattleLog(playertag: string): Promise<BattleResult> {
  return fetchValidated('getBattleLog', 'player', normalizeTag(playertag), BattleLogSchema);
}

const ClanMemberSchema = z
  .object({
    tag: z.string(),
    name: z.string(),
  })
  .passthrough(); // Allow other properties but ensure tag and name exist

const ClanSchema = z
  .object({
    tag: z.string(),
    name: z.string(),
    description: z.string(),
    badgeId: z.number(),
    type: z.string(),
    requiredTrophies: z.number(),
    location: z.object({ name: z.string() }),
    members: z.number(),
    memberList: z.array(ClanMemberSchema),
    clanWarTrophies: z.number(),
  })
  .passthrough(); // Allow other clan properties

export type Clan = z.infer<typeof ClanSchema>;
type ClanResult = Clan | ClashApiError;
export async function getClan(clantag: string): Promise<ClanResult> {
  return fetchValidated('getClan', 'clan', normalizeTag(clantag), ClanSchema, keepNamedMembers);
}

/** Drop memberList entries without a tag and name, so one odd member doesn't fail the whole clan. */
function keepNamedMembers(raw: unknown): unknown {
  const data = raw as { memberList?: unknown };
  if (!Array.isArray(data?.memberList)) return raw;
  return {
    ...data,
    memberList: data.memberList.filter((member: unknown) => {
      const m = member as { tag?: unknown; name?: unknown } | null;
      return m?.tag && m?.name;
    }),
  };
}

// const ClanMemberEntrySchema = z
//   .object({
//     tag: z.string(),
//     name: z.string(),
//     role: z.string(),
//   })
//   .loose();

// const ClanMemberListSchema = z.object({
//   items: z.array(ClanMemberEntrySchema),
// });

// type ClanMember = z.infer<typeof ClanMemberEntrySchema>; // One member
// type ClanMemberResult = ClanMember[] | FetchError; // The array you want returned

// export async function getClanMembers(clantag: string): Promise<ClanMemberResult> {
//   clantag = normalizeTag(clantag);
//   const url = `https://proxy.royaleapi.dev/v1/clans/${encodeURIComponent(clantag)}/members`;
//   const data = await fetchData(url);
//   if (isFetchError(data)) {
//     return data; // Error data
//   }

//   const parsed = ClanMemberListSchema.safeParse(data);
//   if (!parsed.success) {
//     return {
//       error: true,
//       statusCode: 400,
//       reason: 'Invalid clan structure',
//     };
//   }
//   return parsed.data.items;
// }

const RiverRaceParticipantSchema = z.object({
  tag: z.string(),
  name: z.string(),
  fame: z.number(),
  repairPoints: z.number(),
  boatAttacks: z.number(),
  decksUsed: z.number(),
  decksUsedToday: z.number(),
});

const RiverRaceClanSchema = z.object({
  tag: z.string(),
  name: z.string(),
  badgeId: z.number(),
  fame: z.number(),
  repairPoints: z.number(),
  periodPoints: z.number().optional(), // Sometimes only present for clan
  clanScore: z.number(), // Sometimes only present for clan
  participants: z.array(RiverRaceParticipantSchema),
});

const CurrentRiverRaceSchema = z.object({
  state: z.string(),
  clan: RiverRaceClanSchema,
  clans: z.array(RiverRaceClanSchema),
  sectionIndex: z.number(),
  periodIndex: z.number(),
  periodType: z.string(),
});

export type CurrentRiverRace = z.infer<typeof CurrentRiverRaceSchema>;
type CurrentRiverRaceResult = CurrentRiverRace | ClashApiError;

export async function getCurrentRiverRace(clantag: string): Promise<CurrentRiverRaceResult> {
  return fetchValidated('getCurrentRiverRace', 'clan', normalizeTag(clantag), CurrentRiverRaceSchema);
}

const RiverRaceLogStandingSchema = z.object({
  rank: z.number(),
  trophyChange: z.number(),
  clan: RiverRaceClanSchema, // clan is an object, not an array
});

const RiverRaceLogItemSchema = z.object({
  seasonId: z.number(),
  sectionIndex: z.number(),
  createdDate: z.string(),
  standings: z.array(RiverRaceLogStandingSchema),
});

const RiverRaceLogSchema = z.object({
  items: z.array(RiverRaceLogItemSchema),
});

type CurrentRiverRaceLogSchema = z.infer<typeof RiverRaceLogSchema>;
export type CurrentRiverRaceLogResult = CurrentRiverRaceLogSchema | ClashApiError;
export type RiverRaceLogSuccess = CurrentRiverRaceLogSchema;

export async function getRiverRaceLog(clantag: string): Promise<CurrentRiverRaceLogResult> {
  return fetchValidated('getRiverRaceLog', 'clan', normalizeTag(clantag), RiverRaceLogSchema);
}

// async function main() {
//   // const apiTest = await getPlayer('    J2oY2QGoY    ');
//   // console.log(apiTest);
//   const apiTest = await getPlayer('   #P9J2d92 JCL         ');
//   // console.log(apiTest);
// }

// if (import.meta.url === `file://${process.argv[1]}`) {
//   main();
// }

export const CR_API = {
  getPlayer,
  getClan,
  // getClanMembers,
  getCurrentRiverRace,
  getRiverRaceLog,
  getBattleLog,
  normalizeTag,
};
