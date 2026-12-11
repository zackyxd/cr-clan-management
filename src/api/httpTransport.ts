/**
 * HTTP transport for the Clash Royale API (through the RoyaleAPI proxy).
 *
 * - Rate limit: a Bottleneck limiter. Each attempt takes its own slot; backoff waits outside it, so a
 *   failing call never holds a slot while it sleeps.
 * - Retry: one policy. Transient failures (429, 5xx, timeout, network) are retried RETRY_DELAYS_MS.length
 *   times; anything else fails at once.
 */

import axios, { isAxiosError } from 'axios';
import Bottleneck from 'bottleneck';
import 'dotenv-flow/config';
import logger from '../logger.js';
import { logApiResponse } from './dev-logger.js';
import type { ClashEndpoint, ClashTransport, TransportResult } from './clashTransport.js';

const TIMEOUT_MS = 15_000;
/** Wait before each retry of a transient failure. */
const RETRY_DELAYS_MS = [1_000, 3_000];

const PATHS: Record<ClashEndpoint, (encodedTag: string) => string> = {
  getPlayer: (t) => `players/${t}`,
  getBattleLog: (t) => `players/${t}/battlelog`,
  getClan: (t) => `clans/${t}`,
  getCurrentRiverRace: (t) => `clans/${t}/currentriverrace`,
  getRiverRaceLog: (t) => `clans/${t}/riverracelog`,
};

const limiter = new Bottleneck({
  reservoir: 50,
  reservoirRefreshAmount: 50,
  reservoirRefreshInterval: 1000,
  maxConcurrent: 5,
});

const crAxios = axios.create({
  baseURL: 'https://proxy.royaleapi.dev/v1/',
  headers: { Authorization: `Bearer ${process.env.CR_KEY}` },
  timeout: TIMEOUT_MS,
});

type AttemptOutcome = TransportResult | { ok: false; kind: 'transient'; reason: string };

/** Classify one request. Never throws. */
async function attempt(request: (path: string) => Promise<unknown>, path: string): Promise<AttemptOutcome> {
  try {
    const data = await request(path);
    if (data === null || data === undefined || data === '') {
      return { ok: false, kind: 'transient', reason: 'Empty response' };
    }
    return { ok: true, data };
  } catch (error) {
    if (!isAxiosError(error)) {
      return { ok: false, kind: 'transient', reason: `Unexpected error: ${String(error)}` };
    }
    const status = error.response?.status;
    if (status === undefined) {
      return { ok: false, kind: 'transient', reason: `No response (${error.code ?? 'network error'})` };
    }
    if (status === 404 || status === 400) return { ok: false, kind: 'notFound', reason: `HTTP ${status}` };
    if (status === 403 || status === 401) return { ok: false, kind: 'auth', reason: `HTTP ${status}` };
    if (status === 429 || status >= 500) return { ok: false, kind: 'transient', reason: `HTTP ${status}` };
    return { ok: false, kind: 'unavailable', reason: `HTTP ${status}` };
  }
}

export interface HttpTransportDeps {
  /** One rate-limited GET returning the response body; throws axios errors. */
  request: (path: string) => Promise<unknown>;
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

export function createHttpTransport({
  request,
  retryDelaysMs = RETRY_DELAYS_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}: HttpTransportDeps): ClashTransport {
  return {
    async get(endpoint, tag) {
      const path = PATHS[endpoint](encodeURIComponent(tag));

      for (let n = 0; ; n++) {
        const outcome = await attempt(request, path);
        if (outcome.ok) {
          await logApiResponse(endpoint, tag, outcome.data);
          return outcome;
        }
        if (outcome.kind !== 'transient') {
          if (outcome.kind === 'notFound') logger.debug(`[CR API] ${endpoint} ${tag} not found: ${outcome.reason}`);
          else logger.warn(`[CR API] ${endpoint} ${tag} failed: ${outcome.reason}`);
          return outcome;
        }
        if (n >= retryDelaysMs.length) {
          logger.warn(`[CR API] ${endpoint} ${tag} unavailable after ${n} retries: ${outcome.reason}`);
          return { ok: false, kind: 'unavailable', reason: outcome.reason };
        }
        logger.warn(`[CR API] ${endpoint} ${tag} ${outcome.reason}; retrying in ${retryDelaysMs[n]}ms`);
        // Sleep outside the limiter: the slot was released when the request settled.
        await sleep(retryDelaysMs[n]);
      }
    },
  };
}

/** The real transport: each attempt waits for its own limiter slot. */
export const httpTransport = createHttpTransport({
  request: (path) => limiter.schedule(() => crAxios.get<unknown>(path)).then((res) => res.data),
});
