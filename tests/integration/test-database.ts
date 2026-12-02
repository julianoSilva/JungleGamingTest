import { Client } from 'pg';
import { readdir } from 'node:fs/promises';
import { installFixtureGrants } from '../auth/provider-fixture';

export async function createTestDatabase(options: { providerGrants?: string[] } = {}) {
  if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required');
  const name = `wager_test_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = new Client({ connectionString: process.env.TEST_DATABASE_URL, connectionTimeoutMillis: 5000 });
  const target = new URL(process.env.TEST_DATABASE_URL); target.pathname = `/${name}`;
  const url = target.toString();
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  const dispose = async () => {
    try { await client.end(); }
    finally {
      try { await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); }
      finally { await admin.end(); }
    }
  };
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    await client.connect();
    const migrations = await readdir(new URL('../../migrations/', import.meta.url));
    for (const filename of migrations.filter(name => name.endsWith('.up.sql')).sort()) {
      await client.query(await Bun.file(new URL(`../../migrations/${filename}`, import.meta.url)).text());
    }
    await installFixtureGrants(client, options.providerGrants ?? []);
    return { client, url, dispose };
  } catch (error) { await dispose(); throw error; }
}
