import type { Pool, PoolClient } from 'pg';

/** Empty every table in the test database (the schema is rebuilt once per run in jest.global-setup.ts). */
export async function resetDB(client: Pool | PoolClient) {
  const tables = await client.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'pgmigrations'`,
  );
  await client.query(`TRUNCATE ${tables.rows.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
}
