import dotenv from 'dotenv';
import { pool } from './src/db.ts';
import { useClashTransport } from './src/api/CR_API.ts';
import { createFixtureTransport } from './src/api/fixtureTransport.ts';
// Load .env.test before tests run. The schema itself is rebuilt once per run in jest.global-setup.ts.
dotenv.config({ path: '.env.test', quiet: true });

// Never call the live Clash API from tests: serve recorded fixtures (a missing fixture is notFound).
// The opt-in contract test (CR_API_LIVE_TESTS=1) swaps the HTTP transport back in itself.
useClashTransport(createFixtureTransport());

afterAll(async () => {
  await pool.end();
});
