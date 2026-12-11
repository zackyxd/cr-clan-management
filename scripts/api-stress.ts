/**
 * Fire a burst of real Clash API calls at once and report how they came back.
 *
 *   npm run api-stress            # 100 calls
 *   npm run api-stress -- 300     # 300 calls
 *
 * Every call goes through the real HTTP transport (rate limiter + retries), even if MOCK_API_DATA=true.
 * Retries show up in the log as "[CR API] ... retrying in ...ms". The summary counts how many calls
 * finally succeeded vs failed after retries.
 */
import { CR_API, useClashTransport } from '../src/api/CR_API.js';
import { httpTransport } from '../src/api/httpTransport.js';

useClashTransport(httpTransport);

const total = Number(process.argv[2] ?? 100);
const calls = [
  () => CR_API.getClan('#LUR8GG9U'),
  () => CR_API.getCurrentRiverRace('#LUR8GG9U'),
  () => CR_API.getRiverRaceLog('#LUR8GG9U'),
  () => CR_API.getClan('#9U82JJ0Y'),
  () => CR_API.getPlayer('#8JJJ0YLJ'),
  () => CR_API.getPlayer('#8JQV8PR0Q'),
];

const started = Date.now();
const results = await Promise.all(
  Array.from({ length: total }, async (_, i) => {
    const t0 = Date.now();
    const res = await calls[i % calls.length]();
    return { outcome: res.ok ? 'ok' : res.error.kind, ms: Date.now() - t0 };
  }),
);

const counts: Record<string, number> = {};
for (const r of results) counts[r.outcome] = (counts[r.outcome] ?? 0) + 1;
const times = results.map((r) => r.ms).sort((a, b) => a - b);

console.log(`\n${total} calls in ${((Date.now() - started) / 1000).toFixed(1)}s`);
console.log('Outcomes:', counts);
console.log(`Per-call latency: median ${times[Math.floor(times.length / 2)]}ms, slowest ${times[times.length - 1]}ms`);
process.exit(0);
