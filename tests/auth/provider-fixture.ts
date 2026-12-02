import type { Client } from 'pg';
export const fixtureProviderClients = Object.fromEntries(['provider-a', 'provider-b', 'logging', 'metrics', 'operations', 'runtime', 'local-demo', 'stress', 'other-provider'].map(id => [id, id]));

/** Explicit administrative fixture grants, only in disposable test databases. Never an application migration. */
export async function installFixtureGrants(client: Client, providers: string[]) {
  if (!providers.length) return;
  await client.query('CREATE TABLE IF NOT EXISTS public.fixture_providers(provider_id text PRIMARY KEY)');
  await client.query('INSERT INTO public.fixture_providers SELECT unnest($1::text[]) ON CONFLICT DO NOTHING', [providers]);
  await client.query(`CREATE OR REPLACE FUNCTION public.grant_fixture_wallet() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    INSERT INTO wagering.provider_wallet_access(provider_id,wallet_id) SELECT provider_id,NEW.id FROM public.fixture_providers;
    RETURN NEW; END $$;
    DROP TRIGGER IF EXISTS fixture_wallet_grants ON wagering.wallets;
    CREATE TRIGGER fixture_wallet_grants AFTER INSERT ON wagering.wallets FOR EACH ROW EXECUTE FUNCTION public.grant_fixture_wallet()`);
}
