import { Client } from 'pg';
import { fixtureProviderClients, installFixtureGrants } from './provider-fixture';
if (!/^wager-(acceptance|demo|stress)-[a-f0-9]{12}$/.test(process.env.ACCEPTANCE_PROJECT ?? '')) throw new Error('Fixture grants require a generated isolated project');
const client = new Client({ connectionString: process.env.DATABASE_URL });
try { await client.connect(); await installFixtureGrants(client, Object.values(fixtureProviderClients)); } finally { await client.end(); }
