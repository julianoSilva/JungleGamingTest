import 'reflect-metadata';
import { fetch, fixtureAuthorization } from '../auth/financial-client';
import { fixtureProviderClients } from '../auth/provider-fixture';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { request as httpRequest } from 'node:http';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { AppModule } from '../../src/app.module';
import { createTestDatabase } from './test-database';
import { prepareWagerRequest } from '../../src/modules/wagering/application/wager-request';
import { WagerTransaction } from '../../src/modules/wagering/domain/wager-transaction';
import { Money } from '../../src/shared/domain/money';
import { newWagerRecord } from '../../src/shared/infrastructure/persistence/mappers';
import { WagerEntity } from '../../src/shared/infrastructure/persistence/entities';
import type { SubmissionResponse, TransactionView } from '../../src/modules/wagering/application/processing-result';

describe.skipIf(!process.env.TEST_DATABASE_URL)('Wager HTTP API with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof createTestDatabase>>;
  let app: INestApplication;
  let base: string;
  beforeAll(async () => {
    fixture = await createTestDatabase({ providerGrants: Object.values(fixtureProviderClients) }); const previous = process.env.DATABASE_URL;
    try {
      process.env.DATABASE_URL = fixture.url;
      app = await NestFactory.create(AppModule, { logger: false }); await app.listen(0, '127.0.0.1'); base = await app.getUrl();
    } finally { if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous; }
  }, 30_000);
  afterAll(async () => { try { await app?.close(); } finally { await fixture?.dispose(); } });
  afterEach(async () => {
    const audit = await fixture.client.query(`SELECT w.id FROM wagering.wallets w WHERE balance < 0 OR balance <>
      (SELECT COALESCE(sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END),0)
       FROM wagering.wallet_ledger_entries WHERE wallet_id=w.id)`);
    expect(audit.rows).toEqual([]);
  });

  async function open(amount = '100') {
    const response = await fetch(`${base}/wallets`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerId: crypto.randomUUID(), initialBalance: { amount, currency: 'BRL' } }) });
    expect(response.status).toBe(201);
    return await response.json() as { id: string; playerId: string; balance: { amount: string; currency: string }; version: number };
  }
  type TestWallet = Awaited<ReturnType<typeof open>>;
  const input = (wallet: TestWallet, kind = 'BET', amount = '20') => ({
    providerId: 'provider-a', externalTransactionId: crypto.randomUUID(), walletId: wallet.id, playerId: wallet.playerId,
    roundId: 'round', gameId: 'game', kind, money: { amount, currency: 'BRL' },
  });
  const submit = (body: unknown, key = crypto.randomUUID(), extra: Record<string, string> = {}) => fetch(`${base}/wagering/transactions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key, ...extra }, body: JSON.stringify(body),
  });
  async function snapshot(walletId: string) {
    return (await fixture.client.query(`SELECT balance,version,
      (SELECT count(*) FROM wagering.wager_transactions WHERE wallet_id=$1) AS transactions,
      (SELECT count(*) FROM wagering.wallet_ledger_entries WHERE wallet_id=$1) AS ledger,
      (SELECT array_agg(id ORDER BY id) FROM wagering.outbox_messages WHERE aggregate_id=$1) AS events
      FROM wagering.wallets WHERE id=$1`, [walletId])).rows[0];
  }
  async function lookup(id: string) {
    const response = await fetch(`${base}/wagering/transactions/${id}`); expect(response.status).toBe(200);
    return await response.json() as TransactionView;
  }

  test('submits a bet and both lookups return the same historical transaction without transport/internal fields', async () => {
    const wallet = await open(); const bet = input(wallet); const key = crypto.randomUUID();
    const response = await submit(bet, key, { 'X-Correlation-Id': 'provider-request-123' });
    expect(response.status).toBe(200); expect(response.headers.get('x-correlation-id')).toBe('provider-request-123');
    const result = await response.json() as SubmissionResponse;
    expect(result).toMatchObject({ status: 'PROCESSED', balance: { amount: '80.00', currency: 'BRL' }, idempotentReplay: false });
    const byId = await lookup(result.transactionId.toUpperCase());
    const byExternal = await fetch(`${base}/providers/${bet.providerId}/wagering/transactions/${bet.externalTransactionId}`);
    expect(byExternal.status).toBe(200); expect(await byExternal.json()).toEqual(byId);
    expect(byId).toMatchObject({ ...bet, transactionId: result.transactionId, kind: 'BET', money: { amount: '20.00', currency: 'BRL' },
      referenceTransactionId: null, status: 'PROCESSED', balance: result.balance });
    expect(byId.createdAt).toMatch(/^\d{4}-.*Z$/); expect(byId.processedAt).not.toBeNull();
    for (const field of ['idempotentReplay', 'idempotencyKey', 'payloadHash', 'result']) expect(byId).not.toHaveProperty(field);
    const events = await fixture.client.query('SELECT payload FROM wagering.outbox_messages WHERE aggregate_id=$1 AND payload->\'data\'->>\'transactionId\'=$2', [wallet.id, result.transactionId]);
    expect(events.rows.every((row) => row.payload.correlationId === 'provider-request-123')).toBe(true);
  });
  test('replay and lookups preserve the original balance after a later win', async () => {
    const wallet = await open(); const bet = input(wallet); const key = crypto.randomUUID();
    const original = await (await submit(bet, key)).json() as SubmissionResponse;
    expect((await submit(input(wallet, 'WIN', '50'))).status).toBe(200); const before = await snapshot(wallet.id);
    const replay = await submit({ ...bet, money: { amount: '20.00', currency: 'BRL' } }, key);
    expect(replay.status).toBe(200); expect(await replay.json()).toEqual({ ...original, idempotentReplay: true });
    expect((await lookup(original.transactionId)).balance.amount).toBe('80.00');
    const current = await (await fetch(`${base}/wallets/${wallet.id}`)).json() as TestWallet; expect(current.balance.amount).toBe('130.00');
    expect(await snapshot(wallet.id)).toEqual(before);
  });
  test('supports WIN, LOSS, REFUND, and ROLLBACK through the same HTTP entry point', async () => {
    const wallet = await open(); const bet = input(wallet); const win = { ...input(wallet, 'WIN', '30'), referenceExternalTransactionId: bet.externalTransactionId };
    expect((await submit(bet)).status).toBe(200); expect((await submit(win)).status).toBe(200);
    expect((await submit(input(wallet, 'LOSS', '0'))).status).toBe(200);
    const refund = await submit({ ...input(wallet, 'REFUND'), referenceExternalTransactionId: bet.externalTransactionId });
    expect(refund.status).toBe(200);
    const rollback = await submit({ ...input(wallet, 'ROLLBACK', '30'), referenceExternalTransactionId: win.externalTransactionId });
    expect(rollback.status).toBe(200);
    const result = await rollback.json() as SubmissionResponse;
    expect((await lookup(result.transactionId)).referenceTransactionId).not.toBeNull();
    expect(await snapshot(wallet.id)).toMatchObject({ balance: '100.00', version: 5, ledger: '5', transactions: '6' });
  });
  test('business rejection returns 422 on original and replay; existing lookup still returns 200', async () => {
    const wallet = await open('10'); const bet = input(wallet); const key = crypto.randomUUID();
    const response = await submit(bet, key); expect(response.status).toBe(422);
    const original = await response.json() as SubmissionResponse;
    expect(original).toHaveProperty('failureCode', 'INSUFFICIENT_FUNDS');
    const replay = await submit(bet, key); expect(replay.status).toBe(422);
    expect(await replay.json()).toEqual({ ...original, idempotentReplay: true });
    expect(await lookup(original.transactionId)).toMatchObject({ status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS', processedAt: null });
    expect(await snapshot(wallet.id)).toMatchObject({ balance: '10.00', version: 1, ledger: '1' });
  });
  test('missing reference returns 202 and lookup exposes the persisted pending state without rescheduling on replay', async () => {
    const wallet = await open(); const body = { ...input(wallet, 'REFUND'), referenceExternalTransactionId: 'missing' }; const key = crypto.randomUUID();
    const response = await submit(body, key); expect(response.status).toBe(202);
    const original = await response.json() as SubmissionResponse;
    expect(original.status).toBe('PENDING_REFERENCE');
    const before = await snapshot(wallet.id);
    const replay = await submit(body, key); expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual({ ...original, idempotentReplay: true });
    expect(await lookup(original.transactionId)).toMatchObject({ status: 'PENDING_REFERENCE', referenceExternalTransactionId: 'missing', referenceTransactionId: null, processedAt: null });
    expect(await snapshot(wallet.id)).toEqual(before);
  });
  test.each(['PENDING', 'FAILED'] as const)('replays a previously accepted %s record with its correct submission/lookup status', async (status) => {
    const wallet = await open(); const body = input(wallet); const key = crypto.randomUUID(); const prepared = prepareWagerRequest(body, key);
    const tx = WagerTransaction.create({ ...prepared.payload, id: crypto.randomUUID(), idempotencyKey: key,
      payloadHash: prepared.payloadHash, money: Money.from(prepared.payload.money), createdAt: new Date() });
    if (status === 'FAILED') tx.fail('PERMANENT_INFRASTRUCTURE_FAILURE');
    const row = newWagerRecord(tx);
    row.result = { transactionId: tx.id, status, balance: wallet.balance,
      ...(status === 'FAILED' ? { failureCode: 'PERMANENT_INFRASTRUCTURE_FAILURE' } : {}) };
    await app.get(MikroORM).em.fork().transactional(async (em) => { em.persist(em.create(WagerEntity, row)); });
    const response = await submit(body, key); expect(response.status).toBe(status === 'FAILED' ? 500 : 202);
    expect(await response.json()).toMatchObject({ transactionId: tx.id, status, balance: wallet.balance, idempotentReplay: true });
    expect((await lookup(tx.id)).status).toBe(status);
  });
  test('internal opening records can be audited by either lookup but cannot be submitted', async () => {
    const wallet = await open();
    const ledger = await (await fetch(`${base}/wallets/${wallet.id}/ledger`)).json() as { items: { transactionId: string }[] };
    const opening = await lookup(ledger.items[0]!.transactionId);
    expect(opening.kind).toBe('OPENING'); expect(opening.providerId).toBe('__internal__');
    const external = await fetch(`${base}/providers/__internal__/wagering/transactions/${wallet.id}`);
    expect(external.status).toBe(200); expect(await external.json()).toEqual(opening);
    expect((await submit(input(wallet, 'OPENING'))).status).toBe(400);
  });
  test('changed payload and new-key external-ID reuse return precise 409 conflicts without changes', async () => {
    const wallet = await open(); const bet = input(wallet); const key = crypto.randomUUID(); await submit(bet, key);
    const before = await snapshot(wallet.id);
    const changed = await submit({ ...bet, money: { amount: '21', currency: 'BRL' } }, key);
    expect(changed.status).toBe(409); expect(await changed.json()).toHaveProperty('code', 'IDEMPOTENCY_CONFLICT');
    const alias = await submit(bet); expect(alias.status).toBe(409);
    expect(await alias.json()).toHaveProperty('code', 'EXTERNAL_TRANSACTION_CONFLICT');
    expect(await snapshot(wallet.id)).toEqual(before);
  });
  test.each([
    { money: { amount: 20, currency: 'BRL' } }, { money: { amount: '-1', currency: 'BRL' } },
    { money: { amount: '1.001', currency: 'BRL' } }, { money: { amount: '1', currency: 'USD' } },
    { providerId: '__internal__' }, { kind: 'LOSS' }, { kind: 'REFUND' }, { referenceExternalTransactionId: 'invalid-for-bet' },
    { unexpected: true }, { walletId: 'invalid' },
  ])('rejects invalid request bodies with a stable 400 code %#', async (change) => {
    const wallet = await open(); const response = await submit({ ...input(wallet), ...change });
    expect(response.status).toBe('providerId' in change ? 403 : 400); expect(await response.json()).toHaveProperty('code');
    expect(await snapshot(wallet.id)).toMatchObject({ balance: '100.00', version: 1, transactions: '1', ledger: '1' });
  });
  test('requires one key and rejects duplicate key/correlation headers before financial effects', async () => {
    const wallet = await open(); const bet = input(wallet);
    const missing = await fetch(`${base}/wagering/transactions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bet) });
    expect(missing.status).toBe(400); expect(await missing.json()).toHaveProperty('code', 'INVALID_INPUT');
    for (const duplicate of ['Idempotency-Key', 'X-Correlation-Id']) {
      const body = JSON.stringify(bet);
      const authorization = await fixtureAuthorization({ providerId: 'provider-a' });
      const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const headers = ['Host', new URL(base).host, 'Authorization', authorization, 'Content-Type', 'application/json', 'Content-Length', String(Buffer.byteLength(body)),
          'Idempotency-Key', 'first-key', ...(duplicate === 'Idempotency-Key' ? ['Idempotency-Key', 'second-key'] : ['X-Correlation-Id', 'first', 'X-Correlation-Id', 'second'])];
        const request = httpRequest(new URL('/wagering/transactions', base), { method: 'POST', headers }, (response) => {
          let text = ''; response.setEncoding('utf8'); response.on('data', (part) => { text += part; });
          response.on('end', () => resolve({ status: response.statusCode!, body: text })); response.on('error', reject);
        });
        request.on('error', reject); request.end(body);
      });
      expect(response.status).toBe(400); expect(JSON.parse(response.body)).toHaveProperty('code', 'INVALID_INPUT');
    }
    expect(await snapshot(wallet.id)).toMatchObject({ transactions: '1', ledger: '1', balance: '100.00' });
  });
  test('malformed JSON gets the same sanitized error contract on wallet and wager routes', async () => {
    for (const route of ['/wallets', '/wagering/transactions']) {
      const response = await fetch(`${base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'bad-json' }, body: '{"financial-secret":' });
      expect(response.status).toBe(400); expect(response.headers.get('x-correlation-id')).not.toBeNull();
      const result = await response.json() as { code: string }; expect(result.code).toBe('INVALID_INPUT');
      expect(JSON.stringify(result)).not.toContain('financial-secret');
    }
  });
  test('conceals inaccessible submission wallets, retains operator 404s and rejects malformed lookups', async () => {
    const wallet = await open(); const body = { ...input(wallet), walletId: crypto.randomUUID() };
    const missingWallet = await submit(body); expect(missingWallet.status).toBe(403);
    expect(await missingWallet.json()).toHaveProperty('code', 'ACCESS_DENIED');
    for (const path of [`/wagering/transactions/${crypto.randomUUID()}`, '/providers/provider-a/wagering/transactions/unknown']) {
      const response = await fetch(`${base}${path}`); expect(response.status).toBe(404);
      expect(await response.json()).toHaveProperty('code', 'TRANSACTION_NOT_FOUND');
    }
    for (const path of ['/wagering/transactions/invalid', '/providers/provider%20a/wagering/transactions/x', '/providers/provider-a/wagering/transactions/bad%20id']) {
      const response = await fetch(`${base}${path}`); expect(response.status).toBe(400);
      expect(await response.json()).toHaveProperty('code', 'INVALID_INPUT');
    }
  });
  test('supports encoded external identifiers and scopes identical external IDs to providers', async () => {
    const wallet = await open(); const externalTransactionId = 'bet/a:1';
    const first = { ...input(wallet), externalTransactionId }; const second = { ...input(wallet), providerId: 'provider-b', externalTransactionId };
    const one = await (await submit(first)).json() as SubmissionResponse; const two = await (await submit(second)).json() as SubmissionResponse;
    expect(one.transactionId).not.toBe(two.transactionId);
    for (const [provider, id] of [[first.providerId, one.transactionId], [second.providerId, two.transactionId]]) {
      const response = await fetch(`${base}/providers/${provider}/wagering/transactions/${encodeURIComponent(externalTransactionId)}`);
      expect(response.status).toBe(200); expect(await response.json()).toHaveProperty('transactionId', id);
    }
  });
  test('concurrent HTTP retries all return one committed result and only one original response', async () => {
    const wallet = await open(); const bet = input(wallet); const key = crypto.randomUUID();
    const responses = await Promise.all(Array.from({ length: 20 }, () => submit(bet, key)));
    expect(responses.every((response) => response.status === 200)).toBe(true);
    const results = await Promise.all(responses.map((response) => response.json() as Promise<SubmissionResponse>));
    expect(results.filter((result) => !result.idempotentReplay)).toHaveLength(1);
    expect(new Set(results.map((result) => result.transactionId)).size).toBe(1);
    const state = await snapshot(wallet.id); expect(state).toMatchObject({ balance: '80.00', version: 2, transactions: '2', ledger: '2' });
    expect(state.events).toHaveLength(4);
  });
  test.each([{ sqlstate: 'P0001', status: 500, code: 'STORAGE_FAILURE' }, { sqlstate: '08006', status: 503, code: 'STORAGE_UNAVAILABLE' }])
    ('distinguishes $code from accepted outcomes without leaking SQL details', async ({ sqlstate, status, code }) => {
      const wallet = await open(); const bet = input(wallet); const key = crypto.randomUUID();
      await fixture.client.query(`CREATE FUNCTION wagering.test_http_storage_failure() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION USING ERRCODE='${sqlstate}',MESSAGE='Injected financial-secret SQL error'; END; $$;
        CREATE TRIGGER test_http_storage_failure BEFORE INSERT ON wagering.wager_transactions FOR EACH ROW EXECUTE FUNCTION wagering.test_http_storage_failure()`);
      try {
        const response = await submit(bet, key); expect(response.status).toBe(status);
        const result = await response.json() as { code: string }; expect(result.code).toBe(code); expect(result).not.toHaveProperty('transactionId');
        expect(JSON.stringify(result)).not.toContain('financial-secret'); expect(JSON.stringify(result)).not.toContain('INSERT');
        expect(await snapshot(wallet.id)).toMatchObject({ balance: '100.00', transactions: '1', ledger: '1' });
      } finally { await fixture.client.query('DROP TRIGGER test_http_storage_failure ON wagering.wager_transactions; DROP FUNCTION wagering.test_http_storage_failure()'); }
      expect((await submit(bet, key)).status).toBe(200);
    });
  test('lookups fail closed on inconsistent saved outcomes, and public liveness remains available', async () => {
    const wallet = await open(); const response = await submit({ ...input(wallet, 'REFUND'), referenceExternalTransactionId: 'missing' });
    const original = await response.json() as SubmissionResponse;
    await fixture.client.query('UPDATE wagering.wager_transactions SET result=NULL WHERE id=$1', [original.transactionId]);
    const lookup = await fetch(`${base}/wagering/transactions/${original.transactionId}`);
    expect(lookup.status).toBe(500); expect(await lookup.json()).toHaveProperty('code', 'STORAGE_FAILURE');
    const live = await fetch(`${base}/health/live`); expect(live.status).toBe(200); expect(await live.json()).toEqual({ status: 'alive' });
  });
});
