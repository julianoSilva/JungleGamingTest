import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { WalletModule } from '../../src/modules/wallets/wallet.module';
import { createTestDatabase } from './test-database';

describe.skipIf(!process.env.TEST_DATABASE_URL)('Wallet HTTP API with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof createTestDatabase>>;
  let app: INestApplication;
  let base: string;
  beforeAll(async () => {
    fixture = await createTestDatabase();
    const previous = process.env.DATABASE_URL;
    try {
      process.env.DATABASE_URL = fixture.url;
      app = await NestFactory.create(WalletModule, { logger: false });
      await app.listen(0, '127.0.0.1');
      base = await app.getUrl();
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
    }
  }, 30_000);
  afterAll(async () => { try { await app?.close(); } finally { await fixture?.dispose(); } });

  const create = (playerId = crypto.randomUUID(), amount = '100.00') => fetch(`${base}/wallets`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playerId, initialBalance: { amount, currency: 'BRL' } }),
  });

  test('funded creation atomically writes wallet, OPENING, credit ledger, and two outbox events', async () => {
    const playerId = crypto.randomUUID();
    const response = await create(playerId, '9007199254740993.01');
    expect(response.status).toBe(201);
    const wallet = await response.json() as { id: string; balance: { amount: string }; version: number };
    expect(wallet.balance.amount).toBe('9007199254740993.01'); expect(wallet.version).toBe(1);
    const tx = await fixture.client.query('SELECT kind,status,result FROM wagering.wager_transactions WHERE wallet_id=$1', [wallet.id]);
    expect(tx.rowCount).toBe(1); expect(tx.rows[0].kind).toBe('OPENING'); expect(tx.rows[0].status).toBe('PROCESSED');
    expect(tx.rows[0].result.balance.amount).toBe(wallet.balance.amount);
    const ledger = await fixture.client.query('SELECT direction,amount,balance_before,balance_after FROM wagering.wallet_ledger_entries WHERE wallet_id=$1', [wallet.id]);
    expect(ledger.rows).toEqual([{ direction: 'CREDIT', amount: wallet.balance.amount, balance_before: '0.00', balance_after: wallet.balance.amount }]);
    const events = await fixture.client.query('SELECT event_type,payload,published_at FROM wagering.outbox_messages WHERE aggregate_id=$1 ORDER BY event_type', [wallet.id]);
    expect(events.rows.map((row) => row.event_type)).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
    expect(events.rows.every((row) => row.published_at === null)).toBe(true);
    expect(events.rows[1].payload.data.walletVersion).toBe(1);
    expect(events.rows[1].payload.data.money.amount).toBe(wallet.balance.amount);
    const lookup = await fetch(`${base}/wallets/${wallet.id}`);
    expect(lookup.status).toBe(200); expect(await lookup.json()).toEqual(wallet);
  });
  test('zero funding creates version 1 with no transaction, ledger, or outbox', async () => {
    const response = await create(crypto.randomUUID(), '0');
    expect(response.status).toBe(201);
    const wallet = await response.json() as { id: string; balance: { amount: string }; version: number };
    expect(wallet.balance.amount).toBe('0.00'); expect(wallet.version).toBe(1);
    for (const table of ['wager_transactions', 'wallet_ledger_entries']) {
      expect((await fixture.client.query(`SELECT count(*) FROM wagering.${table} WHERE wallet_id=$1`, [wallet.id])).rows[0].count).toBe('0');
    }
    expect((await fixture.client.query('SELECT count(*) FROM wagering.outbox_messages WHERE aggregate_id=$1', [wallet.id])).rows[0].count).toBe('0');
    const ledger = await fetch(`${base}/wallets/${wallet.id}/ledger`);
    expect(await ledger.json()).toEqual({ items: [], nextCursor: null });
  });
  test('concurrent duplicate creation returns one 201 and conflicts without orphan financial records', async () => {
    const player = crypto.randomUUID();
    const responses = await Promise.all(Array.from({ length: 10 }, () => create(player)));
    expect(responses.filter((response) => response.status === 201)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 409)).toHaveLength(9);
    const conflict = responses.find((response) => response.status === 409)!;
    expect(await conflict.json()).toHaveProperty('code', 'WALLET_EXISTS');
    expect((await fixture.client.query('SELECT count(*) FROM wagering.wallets WHERE player_id=$1', [player])).rows[0].count).toBe('1');
    expect((await fixture.client.query('SELECT count(*) FROM wagering.wager_transactions WHERE player_id=$1', [player])).rows[0].count).toBe('1');
  });
  test.each([
    {}, { playerId: 'invalid', initialBalance: { amount: '1', currency: 'BRL' } },
    ...['-1', '1.001', '1e3', 'NaN', 'Infinity', ''].map((amount) => ({ playerId: crypto.randomUUID(), initialBalance: { amount, currency: 'BRL' } })),
    { playerId: crypto.randomUUID(), initialBalance: { amount: 1, currency: 'BRL' } },
    { playerId: crypto.randomUUID(), initialBalance: { amount: '1', currency: 'USD' } },
    { playerId: crypto.randomUUID(), initialBalance: { amount: '1', currency: 'BRL' }, kind: 'OPENING' },
  ])('rejects malformed creation input %#', async (body) => {
    const response = await fetch(`${base}/wallets`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    expect(response.status).toBe(400); expect(await response.json()).toHaveProperty('code');
  });
  test('distinguishes missing wallets from malformed IDs', async () => {
    for (const suffix of ['', '/ledger']) {
      expect((await fetch(`${base}/wallets/${crypto.randomUUID()}${suffix}`)).status).toBe(404);
      expect((await fetch(`${base}/wallets/invalid${suffix}`)).status).toBe(400);
    }
  });

  async function appendCredit(walletId: string, playerId: string, timestamp: string) {
    const id = crypto.randomUUID();
    await fixture.client.query('BEGIN');
    try {
      const updated = await fixture.client.query(`UPDATE wagering.wallets SET balance=balance+1,version=version+1,updated_at=now()
        WHERE id=$1 RETURNING balance`, [walletId]);
      await fixture.client.query(`INSERT INTO wagering.wager_transactions
        (id,provider_id,external_transaction_id,idempotency_key,payload_hash,wallet_id,player_id,currency,round_id,game_id,kind,amount,status,created_at,processed_at)
        VALUES ($1::uuid,'test',$1::text,$1::text,$2,$3,$4,'BRL','r','g','WIN',1,'PROCESSED',$5,$5)`, [id, 'a'.repeat(64), walletId, playerId, timestamp]);
      await fixture.client.query(`INSERT INTO wagering.wallet_ledger_entries
        (id,wallet_id,transaction_id,direction,amount,currency,balance_before,balance_after,created_at)
        VALUES ($1,$2,$3,'CREDIT',1,'BRL',$4::numeric-1,$4,$5)`, [crypto.randomUUID(), walletId, id, updated.rows[0].balance, timestamp]);
      await fixture.client.query('COMMIT');
    } catch (error) { await fixture.client.query('ROLLBACK'); throw error; }
  }

  test('paginates with exact timestamps and tie-breaking IDs; validates and binds cursors to wallets', async () => {
    const player = crypto.randomUUID();
    const wallet = await (await create(player, '0')).json() as { id: string };
    for (const timestamp of ['2026-01-01T00:00:00.000001Z', '2026-01-01T00:00:00.000002Z', '2026-01-01T00:00:00.000002Z']) {
      await appendCredit(wallet.id, player, timestamp);
    }
    const expected = await fixture.client.query('SELECT id FROM wagering.wallet_ledger_entries WHERE wallet_id=$1 ORDER BY created_at,id', [wallet.id]);
    let cursor: string | null = null; const seen: string[] = []; let firstCursor = '';
    for (let page = 0; page < 3; page++) {
      const response = await fetch(`${base}/wallets/${wallet.id}/ledger?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      expect(response.status).toBe(200);
      const result = await response.json() as { items: { id: string }[]; nextCursor: string | null };
      expect(result.items).toHaveLength(1); seen.push(result.items[0]!.id);
      cursor = result.nextCursor; if (page === 0) firstCursor = cursor!;
    }
    expect(cursor).toBeNull(); expect(seen).toEqual(expected.rows.map((row) => row.id));
    const other = await (await create(crypto.randomUUID(), '0')).json() as { id: string };
    expect((await fetch(`${base}/wallets/${other.id}/ledger?cursor=${firstCursor}`)).status).toBe(400);
    for (const query of ['cursor=bad', 'limit=0', 'limit=101', 'limit=-1', 'limit=1.5', 'limit=1&limit=2', 'unexpected=1']) {
      expect((await fetch(`${base}/wallets/${wallet.id}/ledger?${query}`)).status).toBe(400);
    }
    const unknown = Buffer.from(JSON.stringify({ v: 1, walletId: wallet.id, entryId: crypto.randomUUID() })).toString('base64url');
    expect((await fetch(`${base}/wallets/${wallet.id}/ledger?cursor=${unknown}`)).status).toBe(400);
  });
  test('outbox insertion failure rolls back wallet, opening, and ledger and returns a sanitized 500', async () => {
    const player = crypto.randomUUID();
    const previous = await fixture.client.query('SELECT count(*) FROM wagering.outbox_messages');
    await fixture.client.query(`CREATE FUNCTION wagering.test_fail_outbox() RETURNS trigger LANGUAGE plpgsql AS
      'BEGIN RAISE EXCEPTION ''Injected outbox failure''; END';
      CREATE TRIGGER test_fail_outbox BEFORE INSERT ON wagering.outbox_messages FOR EACH ROW EXECUTE FUNCTION wagering.test_fail_outbox()`);
    try {
      const response = await create(player);
      expect(response.status).toBe(500); expect(await response.json()).toHaveProperty('code', 'STORAGE_FAILURE');
      expect((await fixture.client.query('SELECT count(*) FROM wagering.wallets WHERE player_id=$1', [player])).rows[0].count).toBe('0');
      expect((await fixture.client.query('SELECT count(*) FROM wagering.wager_transactions WHERE player_id=$1', [player])).rows[0].count).toBe('0');
      expect((await fixture.client.query('SELECT count(*) FROM wagering.outbox_messages')).rows[0].count).toBe(previous.rows[0].count);
      const consistency = await fixture.client.query(`SELECT count(*) FROM wagering.wallets w WHERE balance <>
        (SELECT COALESCE(sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END),0) FROM wagering.wallet_ledger_entries l WHERE l.wallet_id=w.id)`);
      expect(consistency.rows[0].count).toBe('0');
    } finally { await fixture.client.query('DROP TRIGGER test_fail_outbox ON wagering.outbox_messages; DROP FUNCTION wagering.test_fail_outbox()'); }
  });
  test('transient SQL failures return a distinct retryable 503 response', async () => {
    await fixture.client.query(`CREATE FUNCTION wagering.test_transient_failure() RETURNS trigger LANGUAGE plpgsql AS
      'BEGIN RAISE EXCEPTION USING ERRCODE = ''08006'', MESSAGE = ''Injected connection failure''; END';
      CREATE TRIGGER test_transient_failure BEFORE INSERT ON wagering.wallets FOR EACH ROW EXECUTE FUNCTION wagering.test_transient_failure()`);
    try {
      const response = await create();
      expect(response.status).toBe(503);
      expect(await response.json()).toHaveProperty('code', 'STORAGE_UNAVAILABLE');
    } finally { await fixture.client.query('DROP TRIGGER test_transient_failure ON wagering.wallets; DROP FUNCTION wagering.test_transient_failure()'); }
  });
});
