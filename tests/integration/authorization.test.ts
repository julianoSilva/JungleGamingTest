import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Client } from 'pg';
import { NestFactory } from '@nestjs/core';
import { Controller, Get, Module, type INestApplication } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import type { FlushEventArgs } from '@mikro-orm/core';
import { AppModule } from '../../src/app.module';
import { createTestDatabase } from './test-database';
import { fixtureAuthorization, fixtureIssuer, fixtureJwks } from '../auth/signed-fixture';
import { updateProviderWalletAccess } from '../../scripts/lib/provider-wallet-access';

type Caller = 'operator' | 'viewer' | 'monitor' | 'provider-a' | 'provider-b';
let unassignedCalls = 0;
@Controller()
class UnassignedController { @Get('auth05-unassigned') get() { unassignedCalls++; return {}; } }
@Module({ imports: [AppModule], controllers: [UnassignedController] })
class AuthorizationTestModule {}
function gate() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
async function within<T>(promise: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Authorization checkpoint timed out')), 1500); })]); }
  finally { clearTimeout(timer); }
}
describe.skipIf(!process.env.TEST_DATABASE_URL)('HTTP permissions and provider/resource isolation', () => {
  let fixture: Awaited<ReturnType<typeof createTestDatabase>>; let app: INestApplication; let base: string; let orm: MikroORM;
  const jwks = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json(fixtureJwks) }); jwks.unref();
  beforeAll(async () => {
    fixture = await createTestDatabase(); const previous = { ...process.env };
    const settings = { DATABASE_URL: fixture.url, AUTH_ISSUER: fixtureIssuer, AUTH_JWKS_URI: `${jwks.url.origin}/jwks`, AUTH_AUDIENCE: 'wagering-api', AUTH_PROVIDER_CLIENTS: '{"provider-a":"provider-a","provider-b":"provider-b"}' };
    try { Object.assign(process.env, settings); app = await NestFactory.create(AuthorizationTestModule, { logger: false }); await app.listen(0, '127.0.0.1'); base = await app.getUrl(); orm = app.get(MikroORM); }
    finally { for (const key of Object.keys(settings)) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; } }
  }, 30000);
  afterAll(async () => { await app?.close(); jwks.stop(true); await fixture?.dispose(); });
  async function request(caller: Caller, path: string, method = 'GET', body?: unknown, key?: string) {
    return fetch(`${base}${path}`, { method, headers: { Authorization: await fixtureAuthorization(caller.startsWith('provider-') ? { providerId: caller } : caller as 'operator' | 'viewer' | 'monitor'),
      'Content-Type': 'application/json', 'X-Correlation-Id': 'auth05-test', ...(key ? { 'Idempotency-Key': key } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  async function wallet() {
    const response = await request('operator', '/wallets', 'POST', { playerId: crypto.randomUUID(), initialBalance: { amount: '100.00', currency: 'BRL' } });
    expect(response.status).toBe(201); return await response.json() as { id: string; playerId: string };
  }
  const grant = (provider: string, id: string, action = 'grant') => updateProviderWalletAccess(fixture.url, ['provider-a', 'provider-b'], action, provider, id);
  const input = (w: { id: string; playerId: string }, providerId = 'provider-a') => ({ providerId, externalTransactionId: crypto.randomUUID(), walletId: w.id, playerId: w.playerId, roundId: 'round', gameId: 'game', kind: 'WIN', money: { amount: '5.00', currency: 'BRL' } });
  const submit = (caller: Caller, body: ReturnType<typeof input>, key: string = body.externalTransactionId) => request(caller, '/wagering/transactions', 'POST', body, key);
  const counts = async () => (await fixture.client.query(`SELECT (SELECT count(*) FROM wagering.wallets) AS wallets,
    (SELECT count(*) FROM wagering.wager_transactions) AS transactions,(SELECT count(*) FROM wagering.wallet_ledger_entries) AS ledger,
    (SELECT count(*) FROM wagering.outbox_messages) AS outbox,(SELECT count(*) FROM wagering.inbox_messages) AS inbox`)).rows;
  async function denied(response: Response) {
    expect(response.status).toBe(403); expect(response.headers.get('x-correlation-id')).toBe('auth05-test');
    expect(await response.json()).toEqual({ statusCode: 403, code: 'ACCESS_DENIED', message: 'Access denied' });
  }
  test('new routes without an explicit access policy fail closed before their handler runs', async () => {
    await denied(await request('operator', '/auth05-unassigned')); expect(unassignedCalls).toBe(0);
  });
  test('new wallets have no provider access; grants/revokes are idempotent and leave financial rows untouched', async () => {
    const w = await wallet(); const before = await counts();
    expect((await fixture.client.query('SELECT count(*) FROM wagering.provider_wallet_access WHERE wallet_id=$1', [w.id])).rows[0].count).toBe('0');
    await denied(await request('provider-a', `/wallets/${w.id}`));
    expect((await grant('provider-a', w.id)).changed).toBe(true);
    const timestamp = (await fixture.client.query('SELECT granted_at FROM wagering.provider_wallet_access WHERE wallet_id=$1', [w.id])).rows;
    expect((await grant('provider-a', w.id)).changed).toBe(false);
    expect((await fixture.client.query('SELECT granted_at FROM wagering.provider_wallet_access WHERE wallet_id=$1', [w.id])).rows).toEqual(timestamp);
    expect((await request('provider-a', `/wallets/${w.id}`)).status).toBe(200); await denied(await request('provider-b', `/wallets/${w.id}`));
    expect((await grant('provider-a', w.id, 'revoke')).changed).toBe(true); expect((await grant('provider-a', w.id, 'revoke')).changed).toBe(false);
    await denied(await request('provider-a', `/wallets/${w.id}`));
    await expect(grant('unknown', w.id)).rejects.toThrow(); await expect(grant('provider-a', crypto.randomUUID())).rejects.toThrow();
    expect(await counts()).toEqual(before);
  });
  test('caller permissions reject provider administration, viewer mutations, operator impersonation and monitor financial access without effects', async () => {
    const w = await wallet(); await grant('provider-a', w.id); const before = await counts();
    for (const [caller, method, path] of [
      ['provider-a', 'POST', '/wallets'], ['provider-a', 'GET', `/wallets/${w.id}/ledger`], ['provider-a', 'POST', `/wallets/${w.id}/reconciliation`], ['provider-a', 'GET', '/metrics'],
      ['viewer', 'POST', '/wallets'], ['viewer', 'POST', `/wallets/${w.id}/reconciliation`], ['operator', 'POST', '/wagering/transactions'],
      ['monitor', 'GET', `/wallets/${w.id}`], ['monitor', 'GET', `/wagering/transactions/${crypto.randomUUID()}`],
    ] as const) await denied(await request(caller, path, method, method === 'POST' ? input(w) : undefined, 'denied-key'));
    expect((await request('viewer', `/wallets/${w.id}/ledger`)).status).toBe(200);
    expect((await request('operator', `/wallets/${w.id}/reconciliation`, 'POST')).status).toBe(200);
    expect((await request('monitor', '/metrics')).status).toBe(200); expect(await counts()).toEqual(before);
  });
  test('shared balance grants do not reveal another provider transaction, internal opening or global idempotency outcome', async () => {
    const w = await wallet(); await grant('provider-a', w.id); await grant('provider-b', w.id);
    const a = input(w); const aResponse = await submit('provider-a', a); expect(aResponse.status).toBe(200);
    const saved = await aResponse.json() as { transactionId: string; balance: { amount: string } };
    const b = input(w, 'provider-b'); expect((await submit('provider-b', b)).status).toBe(200);
    const before = await counts();
    for (const caller of ['provider-a', 'provider-b'] as const) {
      const current = await request(caller, `/wallets/${w.id}`); expect(current.status).toBe(200); expect((await current.json() as { balance: { amount: string } }).balance.amount).toBe('110.00');
    }
    expect((await request('provider-a', `/wagering/transactions/${saved.transactionId}`)).status).toBe(200);
    await denied(await request('provider-b', `/wagering/transactions/${saved.transactionId}`));
    await denied(await request('provider-b', `/providers/provider-a/wagering/transactions/${a.externalTransactionId}`));
    expect((await request('provider-b', `/providers/provider-b/wagering/transactions/${a.externalTransactionId}`)).status).toBe(404);
    const opening = (await fixture.client.query("SELECT id,external_transaction_id FROM wagering.wager_transactions WHERE wallet_id=$1 AND kind='OPENING'", [w.id])).rows[0]!;
    await denied(await request('provider-a', `/wagering/transactions/${opening.id}`));
    await denied(await request('provider-a', `/providers/__internal__/wagering/transactions/${opening.external_transaction_id}`));
    expect((await request('operator', `/wagering/transactions/${opening.id}`)).status).toBe(200);
    await denied(await submit('provider-b', a));
    await denied(await submit('provider-b', input(w, 'provider-b'), a.externalTransactionId));
    const replay = await submit('provider-a', a); expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ transactionId: saved.transactionId, balance: saved.balance, idempotentReplay: true });
    expect((await submit('provider-a', { ...a, money: { amount: '6.00', currency: 'BRL' } })).status).toBe(409);
    expect((await submit('provider-a', a, 'different-key')).status).toBe(409);
    expect(await counts()).toEqual(before);
  });
  test('revoking wallet access blocks fresh work, both lookup routes and exact replay; missing and ungranted UUIDs are indistinguishable', async () => {
    const w = await wallet(); await grant('provider-a', w.id); const a = input(w); const response = await submit('provider-a', a);
    const saved = await response.json() as { transactionId: string }; await grant('provider-a', w.id, 'revoke'); const before = await counts();
    await denied(await submit('provider-a', a)); await denied(await submit('provider-a', input(w)));
    for (const path of [`/wallets/${w.id}`, `/wallets/${crypto.randomUUID()}`, `/wagering/transactions/${saved.transactionId}`, `/wagering/transactions/${crypto.randomUUID()}`,
      `/providers/provider-a/wagering/transactions/${a.externalTransactionId}`]) await denied(await request('provider-a', path));
    expect((await request('provider-a', '/providers/provider-a/wagering/transactions/missing')).status).toBe(404);
    expect((await request('operator', `/wallets/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await request('provider-a', '/wallets/invalid')).status).toBe(400); expect(await counts()).toEqual(before);
  });
  test('same-provider global-key conflicts authorize the actual saved wallet before disclosing a conflict', async () => {
    const original = await wallet(); const target = await wallet(); await grant('provider-a', original.id); await grant('provider-a', target.id);
    const a = input(original); expect((await submit('provider-a', a)).status).toBe(200); await grant('provider-a', original.id, 'revoke');
    const before = await counts(); await denied(await submit('provider-a', input(target), a.externalTransactionId)); expect(await counts()).toEqual(before);
  });
  test('another provider winning the key while the target wallet is locked is denied on post-lock replay resolution', async () => {
    const a = await wallet(); const b = await wallet(); await grant('provider-a', a.id); await grant('provider-b', b.id);
    const key = crypto.randomUUID(); const blocker = new Client({ connectionString: fixture.url }); await blocker.connect();
    let pending: Promise<Response> | undefined;
    try {
      await blocker.query('BEGIN'); const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await blocker.query('SELECT id FROM wagering.wallets WHERE id=$1 FOR UPDATE', [b.id]); pending = submit('provider-b', input(b, 'provider-b'), key);
      await within((async () => { while (!(await fixture.client.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND application_name='wager-processor' AND $1=ANY(pg_blocking_pids(pid))", [pid])).rowCount) await Bun.sleep(10); })());
      expect((await submit('provider-a', input(a), key)).status).toBe(200); const before = await counts();
      await blocker.query('ROLLBACK'); await denied(await pending); expect(await counts()).toEqual(before);
    } finally { await blocker.query('ROLLBACK').catch(() => {}); await pending?.catch(() => {}); await blocker.end(); }
  }, 15000);
  test('unique-index collision reload checks the winning stored provider after rolling back the loser', async () => {
    const a = await wallet(); const b = await wallet(); await grant('provider-a', a.id); await grant('provider-b', b.id);
    const key = crypto.randomUUID(); const reached = gate(); const release = gate(); let paused = false;
    orm.em.getEventManager().registerSubscriber({ async onFlush(args: FlushEventArgs) {
      if (!paused && args.em.getUnitOfWork().getChangeSets().some(change => change.name === 'WagerRecord' && change.entity.idempotencyKey === key && change.entity.providerId === 'provider-b')) {
        paused = true; reached.resolve(); await release.promise;
      }
    } });
    const pending = submit('provider-b', input(b, 'provider-b'), key);
    try {
      await within(reached.promise); expect((await submit('provider-a', input(a), key)).status).toBe(200); const before = await counts();
      release.resolve(); await denied(await pending); expect(await counts()).toEqual(before);
      expect((await fixture.client.query('SELECT provider_id FROM wagering.wager_transactions WHERE idempotency_key=$1', [key])).rows).toEqual([{ provider_id: 'provider-a' }]);
    } finally { release.resolve(); await pending.catch(() => {}); }
  }, 15000);
  test('unavailable grant storage fails closed and recovers without financial effects', async () => {
    const w = await wallet(); await grant('provider-a', w.id); const before = await counts();
    await fixture.client.query('ALTER TABLE wagering.provider_wallet_access RENAME TO auth05_unavailable_grants');
    try {
      for (const response of [await request('provider-a', `/wallets/${w.id}`), await submit('provider-a', input(w))]) {
        expect(response.status).toBe(503); expect(await response.json()).toEqual({ statusCode: 503, code: 'STORAGE_UNAVAILABLE', message: 'Authorization storage is temporarily unavailable' });
      }
    } finally { await fixture.client.query('ALTER TABLE wagering.auth05_unavailable_grants RENAME TO provider_wallet_access'); }
    expect((await request('provider-a', `/wallets/${w.id}`)).status).toBe(200); expect(await counts()).toEqual(before);
  });
  test('grant migration rolls down/up transactionally and never backfills provider access', async () => {
    await fixture.client.query('BEGIN');
    try {
      await fixture.client.query(await Bun.file(new URL('../../migrations/0004_provider_wallet_access.down.sql', import.meta.url)).text());
      expect((await fixture.client.query("SELECT to_regclass('wagering.provider_wallet_access') AS name")).rows[0].name).toBeNull();
      await fixture.client.query(await Bun.file(new URL('../../migrations/0004_provider_wallet_access.up.sql', import.meta.url)).text());
      expect((await fixture.client.query('SELECT count(*) FROM wagering.provider_wallet_access')).rows[0].count).toBe('0');
    } finally { await fixture.client.query('ROLLBACK'); }
  });
});
