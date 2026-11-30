import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { loadEnvironment } from '../src/config/environment';

const direction = process.argv[2] ?? 'up';
if (direction !== 'up' && direction !== 'down') throw new Error('Use up or down');
const directory = new URL('../migrations/', import.meta.url);
const client = new Client({ connectionString: loadEnvironment().databaseUrl });
await client.connect();
try {
  // Serialize migration runners across processes; this is not a wallet lock.
  await client.query('SELECT pg_advisory_lock(72401981)');
  await client.query(`CREATE TABLE IF NOT EXISTS public.schema_migrations (
    name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const applied = await client.query<{ name: string }>('SELECT name FROM public.schema_migrations ORDER BY name');
  const names = new Set(applied.rows.map((row) => row.name));
  const available = (await readdir(fileURLToPath(directory))).filter((name) => name.endsWith('.up.sql')).sort();
  const latest = applied.rows.at(-1)?.name;
  const targets = direction === 'up' ? available.filter((name) => !names.has(name)) : latest ? [latest] : [];
  for (const name of targets) {
    const filename = direction === 'up' ? name : name.replace('.up.sql', '.down.sql');
    const sql = await Bun.file(new URL(filename, directory)).text();
    await client.query('BEGIN');
    try {
      await client.query(sql);
      if (direction === 'up') await client.query('INSERT INTO public.schema_migrations(name) VALUES ($1)', [name]);
      else await client.query('DELETE FROM public.schema_migrations WHERE name = $1', [name]);
      await client.query('COMMIT');
      console.log(`${direction}: ${name}`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }
} finally {
  await client.end();
}
