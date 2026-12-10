// Runs once per `npm test`: rebuild the test database schema from the migrations.
import { execSync } from 'child_process';
import dotenv from 'dotenv';

export default function globalSetup() {
  dotenv.config({ path: '.env.test', quiet: true });

  // This drops the whole public schema, so refuse to touch anything not named as a test database.
  const pgDatabase = process.env.PGDATABASE ?? '';
  const urlDatabase = (process.env.DATABASE_URL ?? '').split('/').pop()?.split('?')[0] ?? '';
  for (const name of [pgDatabase, urlDatabase]) {
    if (!/test/i.test(name)) {
      throw new Error(`Refusing to reset database "${name}": .env.test must point at a database with "test" in its name`);
    }
  }

  execSync('npm run migrate:test:fresh', { stdio: ['ignore', 'ignore', 'inherit'] });
}
