import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { request } from 'node:http';
import type { MikroORM } from '@mikro-orm/postgresql';
import { WalletModule } from '../../src/modules/wallets/wallet.module';
import { WalletService } from '../../src/modules/wallets/application/wallet-service';
import { PostgresWalletStore } from '../../src/modules/wallets/infrastructure/postgres-wallet-store';
import { createOrm } from '../../src/shared/infrastructure/persistence/orm';
import { ProcessWager } from '../../src/modules/wagering/application/process-wager';
import { PostgresWagerProcessingStore } from '../../src/modules/wagering/infrastructure/postgres-wager-processing-store';
import { createTestDatabase } from './test-database';

describe.skipIf(!process.env.TEST_DATABASE_URL)('Wallet reconciliation HTTP and PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof createTestDatabase>>; let app: INestApplication; let base: string; let orm: MikroORM;
  let wallets: WalletService; let processor: ProcessWager;
  beforeAll(async () => {
    fixture = await createTestDatabase(); orm = await createOrm(fixture.url);
    wallets = new WalletService(new PostgresWalletStore(orm)); processor = new ProcessWager(new PostgresWagerProcessingStore(orm));
    const previous = process.env.DATABASE_URL;
    try { process.env.DATABASE_URL = fixture.url; app = await NestFactory.create(WalletModule, { logger: false }); await app.listen(0, '127.0.0.1'); base = await app.getUrl(); }
    finally { if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous; }
  }, 30_000);
  afterAll(async () => { try { await app?.close(); await orm?.close(true); } finally { await fixture?.dispose(); } });
  const open = (amount = '100') => wallets.create(crypto.randomUUID(), { amount, currency: 'BRL' });
  type TestWallet = Awaited<ReturnType<typeof open>>;
  const check = (id: string, options: RequestInit = {}) => fetch(`${base}/wallets/${id}/reconciliation`, { method: 'POST', ...options });
  const money = (amount: string) => ({ amount, currency: 'BRL' });
  async function snapshot(id: string) {
    const result: Record<string, unknown> = {};
    for (const [table, column] of [['wallets', 'id'], ['wallet_ledger_entries', 'wallet_id'], ['wager_transactions', 'wallet_id'], ['outbox_messages', 'aggregate_id']]) {
      result[table!] = (await fixture.client.query(`SELECT * FROM wagering.${table} WHERE ${column}=$1 ORDER BY id`, [id])).rows;
    }
    result.inbox = (await fixture.client.query('SELECT * FROM wagering.inbox_messages ORDER BY consumer_name,message_id')).rows;
    return result;
  }
  function wager(wallet: TestWallet, kind: string, amount: string, reference?: string) {
    const externalTransactionId = crypto.randomUUID();
    const input = { providerId: 'audit', externalTransactionId, playerId: wallet.playerId, walletId: wallet.id,
      roundId: 'r', gameId: 'g', kind, money: money(amount), ...(reference ? { referenceExternalTransactionId: reference } : {}) };
    return { input, run: () => processor.execute(input, externalTransactionId, { correlationId: wallet.id }) };
  }
  test.each(['0', '100', '9007199254740993.01', '999999999999999999.99'])('exact opening reconciliation for %s', async amount => {
    const wallet = await open(amount); const before = await snapshot(wallet.id);
    const response = await check(wallet.id.toUpperCase()); expect(response.status).toBe(200);
    expect(response.headers.get('x-correlation-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(await response.json()).toEqual({ walletId: wallet.id, storedBalance: wallet.balance, calculatedBalance: wallet.balance,
      difference: money('0.00'), consistent: true, checkedEntries: amount === '0' ? 0 : 1 });
    expect(await snapshot(wallet.id)).toEqual(before);
  });
  test('counts every ledger movement, including reversals, but excludes rejection, replay, LOSS and pending references', async () => {
    const wallet = await open('0.30'); const bet = wager(wallet, 'BET', '0.10'); await bet.run();
    await wager(wallet, 'WIN', '0.20').run(); await wager(wallet, 'LOSS', '0').run();
    await wager(wallet, 'REFUND', '0.10', bet.input.externalTransactionId).run();
    await wager(wallet, 'ROLLBACK', '0.10', bet.input.externalTransactionId).run();
    await wager(wallet, 'BET', '999').run(); await bet.run(); await wager(wallet, 'REFUND', '0.01', 'missing').run();
    const before = await snapshot(wallet.id);
    const response = await check(wallet.id, { headers: { 'Content-Type': 'application/json', 'X-Correlation-Id': 'audit-check', 'Idempotency-Key': 'ignored-audit-key' }, body: '{}' });
    expect(response.status).toBe(200); expect(response.headers.get('x-correlation-id')).toBe('audit-check');
    expect(await response.json()).toEqual({ walletId: wallet.id, storedBalance: money('0.60'), calculatedBalance: money('0.60'), difference: money('0.00'), consistent: true, checkedEntries: 5 });
    expect(await snapshot(wallet.id)).toEqual(before);
  });
  for (const stored of ['110.00', '80.00']) test(`reports a ${stored === '110.00' ? 'positive' : 'negative'} discrepancy without repairing data`, async () => {
    const wallet = await open();
    // Deliberate inconsistency in a random disposable database; production migrations stay intact.
    await fixture.client.query('BEGIN');
    try {
      await fixture.client.query('ALTER TABLE wagering.wallets DISABLE TRIGGER wallet_ledger_consistent');
      await fixture.client.query('UPDATE wagering.wallets SET balance=$2,version=version+1 WHERE id=$1', [wallet.id, stored]);
      await fixture.client.query('ALTER TABLE wagering.wallets ENABLE TRIGGER wallet_ledger_consistent'); await fixture.client.query('COMMIT');
    } catch (error) { await fixture.client.query('ROLLBACK'); throw error; }
    const before = await snapshot(wallet.id);
    for (let i = 0; i < 2; i++) {
      const response = await check(wallet.id); expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ walletId: wallet.id, storedBalance: money(stored), calculatedBalance: money('100.00'),
        difference: money(stored === '110.00' ? '10.00' : '-20.00'), consistent: false, checkedEntries: 1 });
    }
    expect(await snapshot(wallet.id)).toEqual(before);
  });
  test('negative diagnostic sums and differences beyond wallet capacity remain exact', async () => {
    const wallet = await open();
    await fixture.client.query('BEGIN');
    try {
      await fixture.client.query('ALTER TABLE wagering.wallet_ledger_entries DISABLE TRIGGER USER');
      await fixture.client.query(`UPDATE wagering.wallet_ledger_entries SET direction='DEBIT',amount=999999999999999999.99,
        balance_before=999999999999999999.99,balance_after=0 WHERE wallet_id=$1`, [wallet.id]);
      await fixture.client.query('ALTER TABLE wagering.wallet_ledger_entries ENABLE TRIGGER USER'); await fixture.client.query('COMMIT');
    } catch (error) { await fixture.client.query('ROLLBACK'); throw error; }
    const before = await snapshot(wallet.id); const response = await check(wallet.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ walletId: wallet.id, storedBalance: money('100.00'), calculatedBalance: money('-999999999999999999.99'),
      difference: money('1000000000000000099.99'), consistent: false, checkedEntries: 1 });
    expect(await snapshot(wallet.id)).toEqual(before);
  });
  test.each(['[]', 'null', '{"repair":true}', '"text"', '123'])('rejects unsupported JSON body %s', async body => {
    const response = await check(crypto.randomUUID(), { headers: { 'Content-Type': 'application/json' }, body });
    expect(response.status).toBe(400); expect(await response.json()).toHaveProperty('code', 'INVALID_INPUT');
  });
  test('does not silently accept a nonempty body that the JSON parser did not consume', async () => {
    const response = await check(crypto.randomUUID(), { headers: { 'Content-Type': 'text/plain' }, body: 'repair=true' });
    expect(response.status).toBe(400); expect(await response.json()).toHaveProperty('code', 'INVALID_INPUT');
  });
  test('validates UUID, query, and correlation while preserving safe correlation on handled errors', async () => {
    for (const path of ['/wallets/not-a-uuid/reconciliation', `/wallets/${crypto.randomUUID()}/reconciliation?repair=true`]) {
      const response = await fetch(base + path, { method: 'POST', headers: { 'X-Correlation-Id': 'known-check' } });
      expect(response.status).toBe(400); expect(response.headers.get('x-correlation-id')).toBe('known-check');
      expect(await response.json()).toHaveProperty('code', 'INVALID_INPUT');
    }
    const missing = await check(crypto.randomUUID(), { headers: { 'X-Correlation-Id': 'missing-check' } });
    expect(missing.status).toBe(404); expect(missing.headers.get('x-correlation-id')).toBe('missing-check'); expect(await missing.json()).toHaveProperty('code', 'WALLET_NOT_FOUND');
    for (const correlation of ['contains space', 'x'.repeat(129)]) {
      const response = await check(crypto.randomUUID(), { headers: { 'X-Correlation-Id': correlation } });
      expect(response.status).toBe(400); expect(response.headers.get('x-correlation-id')).not.toBe(correlation);
    }
  });
  test('rejects duplicate correlation headers rather than trusting the first value', async () => {
    const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(`${base}/wallets/${crypto.randomUUID()}/reconciliation`, { method: 'POST',
        headers: ['Host', new URL(base).host, 'Content-Length', '0', 'X-Correlation-Id', 'first', 'X-Correlation-Id', 'second'] }, res => {
        let body = ''; res.on('data', chunk => { body += chunk; }); res.on('end', () => resolve({ status: res.statusCode!, body }));
      }); req.on('error', reject); req.end();
    });
    expect(result.status).toBe(400); expect(JSON.parse(result.body)).toHaveProperty('code', 'INVALID_INPUT');
  });
  test('does not block on a wallet locked by an uncommitted financial write', async () => {
    const wallet = await open(); const writer = await createOrm(fixture.url);
    let reached!: () => void; const flushed = new Promise<void>(resolve => { reached = resolve; });
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    writer.em.getEventManager().registerSubscriber({ async beforeTransactionCommit() { reached(); await gate; } });
    const transaction = wager(wallet, 'BET', '20').input;
    const pending = new ProcessWager(new PostgresWagerProcessingStore(writer)).execute(transaction, transaction.externalTransactionId, { correlationId: wallet.id });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([flushed, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Writer checkpoint timeout')), 3000); })]);
      const response = await check(wallet.id); expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ storedBalance: money('100.00'), calculatedBalance: money('100.00'), consistent: true, checkedEntries: 1 });
    } finally { clearTimeout(timer); release(); await pending; await writer.close(true); }
    expect(await (await check(wallet.id)).json()).toMatchObject({ storedBalance: money('80.00'), calculatedBalance: money('80.00'), consistent: true, checkedEntries: 2 });
  });
  test('continuous concurrent credits and reconciliation never produce a torn snapshot', async () => {
    const wallet = await open(); let completed = false;
    const writes = (async () => { try { for (let i = 0; i < 40; i++) await wager(wallet, 'WIN', '1.01').run(); } finally { completed = true; } })();
    try {
      let checks = 0;
      do {
        const responses = await Promise.all(Array.from({ length: 4 }, () => check(wallet.id)));
        for (const response of responses) {
          expect(response.status).toBe(200); const report = await response.json() as { consistent: boolean; storedBalance: unknown; calculatedBalance: unknown; difference: unknown };
          expect(report.consistent).toBe(true); expect(report.storedBalance).toEqual(report.calculatedBalance); expect(report.difference).toEqual(money('0.00')); checks++;
        }
      } while (!completed);
      expect(checks).toBeGreaterThanOrEqual(4);
    } finally { await writes; }
    expect(await (await check(wallet.id)).json()).toMatchObject({ storedBalance: money('140.40'), consistent: true, checkedEntries: 41 });
  }, 15_000);
  test('unexpected storage failure is sanitized rather than returning a partial report', async () => {
    const wallet = await open();
    await fixture.client.query('ALTER TABLE wagering.wallet_ledger_entries RENAME TO temporarily_unavailable_ledger');
    try {
      const response = await check(wallet.id); expect(response.status).toBe(500);
      const text = await response.text(); expect(JSON.parse(text)).toHaveProperty('code', 'STORAGE_FAILURE');
      expect(text).not.toContain('SELECT'); expect(text).not.toContain('temporarily_unavailable');
    } finally { await fixture.client.query('ALTER TABLE wagering.temporarily_unavailable_ledger RENAME TO wallet_ledger_entries'); }
  });
  test('a blocked database statement times out with 503 and no report', async () => {
    const wallet = await open(); await fixture.client.query('BEGIN');
    try {
      await fixture.client.query('LOCK TABLE wagering.wallet_ledger_entries IN ACCESS EXCLUSIVE MODE');
      const response = await check(wallet.id); expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ statusCode: 503, code: 'STORAGE_UNAVAILABLE' });
    } finally { await fixture.client.query('ROLLBACK'); }
    expect(await (await check(wallet.id)).json()).toHaveProperty('consistent', true);
  }, 10_000);
});
