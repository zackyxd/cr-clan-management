import dotenv from 'dotenv';
import { pool } from './src/db.ts';
// Load .env.test before tests run. The schema itself is rebuilt once per run in jest.global-setup.ts.
dotenv.config({ path: '.env.test', quiet: true });

afterAll(async () => {
  await pool.end();
});
