import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { createTestDatabase } from './test-database';
import { createOrm } from '../../src/shared/infrastructure/persistence/orm';
import { WalletService } from '../../src/modules/wallets/application/wallet-service';
import { PostgresWalletStore } from '../../src/modules/wallets/infrastructure/postgres-wallet-store';
import { ProcessWager } from '../../src/modules/wagering/application/process-wager';
import { PostgresWagerProcessingStore } from '../../src/modules/wagering/infrastructure/postgres-wager-processing-store';
import { prepareWagerRequest } from '../../src/modules/wagering/application/wager-request';
import { WagerTransaction } from '../../src/modules/wagering/domain/wager-transaction';
import { Money } from '../../src/shared/domain/money';
import { newWagerRecord } from '../../src/shared/infrastructure/persistence/mappers';
import { WagerEntity } from '../../src/shared/infrastructure/persistence/entities';

describe.skipIf(!process.env.TEST_DATABASE_URL)('Persistent wager idempotency', () => {
  let fixture: Awaited<ReturnType<typeof createTestDatabase>>;
  let orm: MikroORM;
  let otherOrm: MikroORM;
  let wallets: WalletService;
  let processor: ProcessWager;
  beforeAll(async () => {
    fixture = await createTestDatabase();
    orm = await createOrm(fixture.url); otherOrm = await createOrm(fixture.url);
    wallets = new WalletService(new PostgresWalletStore(orm));
    processor = new ProcessWager(new PostgresWagerProcessingStore(orm));
  }, 30_000);
  afterAll(async () => {
    try { await Promise.all([orm?.close(true), otherOrm?.close(true)]); }
    finally { await fixture?.dispose(); }
  });
  const open = (amount = '100') => wallets.create(crypto.randomUUID(), { amount, currency: 'BRL' });
  type TestWallet = Awaited<ReturnType<typeof open>>;
  const input = (wallet: TestWallet, kind = 'BET', amount = '20') => ({
    providerId: 'provider-a', externalTransactionId: crypto.randomUUID(), playerId: wallet.playerId, walletId: wallet.id,
    roundId: 'round', gameId: 'game', kind, money: { amount, currency: 'BRL' },
  });
  const context = { correlationId: 'idempotency-test' };
  async function snapshot(walletId: string) {
    const result = await fixture.client.query(`SELECT w.balance,w.version,
      w.balance=(SELECT COALESCE(sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END),0)
        FROM wagering.wallet_ledger_entries WHERE wallet_id=w.id) AS consistent,
      (SELECT count(*) FROM wagering.wager_transactions WHERE wallet_id=w.id) AS transactions,
      (SELECT count(*) FROM wagering.wallet_ledger_entries WHERE wallet_id=w.id) AS ledger,
      (SELECT array_agg(id ORDER BY id) FROM wagering.outbox_messages WHERE aggregate_id=w.id) AS events
      FROM wagering.wallets w WHERE w.id=$1`, [walletId]);
    expect(result.rows[0].consistent).toBe(true);
    return result.rows[0];
  }

  test('replays the original balance after later transactions through a newly initialized ORM', async () => {
    const wallet = await open(); const bet = input(wallet); const key = `key:${bet.externalTransactionId}`;
    const original = await processor.execute(bet, key, context);
    expect(original.balance.amount).toBe('80.00');
    await processor.execute(input(wallet, 'WIN', '50'), crypto.randomUUID(), context);
    const before = await snapshot(wallet.id); expect(before.balance).toBe('130.00');
    const restarted = await createOrm(fixture.url);
    try {
      const replay = await new ProcessWager(new PostgresWagerProcessingStore(restarted)).execute(bet, key, { correlationId: 'new-context' });
      expect(replay).toEqual({ ...original, idempotentReplay: true });
    } finally { await restarted.close(true); }
    expect(await snapshot(wallet.id)).toEqual(before);
  });
  test('normalization-equivalent input replays, including money scale and UUID casing', async () => {
    const wallet = await open(); const bet = input(wallet); const key = crypto.randomUUID();
    const original = await processor.execute(bet, key, context);
    const replay = await processor.execute({ ...bet, walletId: bet.walletId.toUpperCase(), playerId: bet.playerId.toUpperCase(),
      money: { currency: 'BRL', amount: '20.00' } }, key, context);
    expect(replay).toEqual({ ...original, idempotentReplay: true });
    expect(await snapshot(wallet.id)).toMatchObject({ balance: '80.00', transactions: '2', ledger: '2' });
  });
  test.each(['amount', 'kind', 'round', 'game', 'provider', 'external', 'wallet', 'player'])('changed %s produces a key conflict with no effects', async (field) => {
    const wallet = await open(); const bet = input(wallet); const key = crypto.randomUUID();
    await processor.execute(bet, key, context); const before = await snapshot(wallet.id);
    const change = { amount: { money: { amount: '21', currency: 'BRL' } }, kind: { kind: 'WIN' },
      round: { roundId: 'different' }, game: { gameId: 'different' }, provider: { providerId: 'different' },
      external: { externalTransactionId: 'different' }, wallet: { walletId: crypto.randomUUID() }, player: { playerId: crypto.randomUUID() } }[field]!;
    await expect(processor.execute({ ...bet, ...change }, key, context)).rejects.toHaveProperty('code', 'IDEMPOTENCY_CONFLICT');
    expect(await snapshot(wallet.id)).toEqual(before);
  });
  test('a new key for an existing provider/external ID conflicts rather than aliasing the operation', async () => {
    const wallet = await open(); const bet = input(wallet);
    await processor.execute(bet, crypto.randomUUID(), context); const before = await snapshot(wallet.id);
    await expect(processor.execute(bet, crypto.randomUUID(), context)).rejects.toHaveProperty('code', 'EXTERNAL_TRANSACTION_CONFLICT');
    expect(await snapshot(wallet.id)).toEqual(before);
  });
  test('key conflict takes precedence when a request collides with two different existing records', async () => {
    const wallet = await open(); const first = input(wallet); const second = input(wallet); const key = crypto.randomUUID();
    await processor.execute(first, key, context); await processor.execute(second, crypto.randomUUID(), context);
    const before = await snapshot(wallet.id);
    await expect(processor.execute(second, key, context)).rejects.toHaveProperty('code', 'IDEMPOTENCY_CONFLICT');
    expect(await snapshot(wallet.id)).toEqual(before);
  });
  test('replays a rejection and its original balance after the wallet has been funded', async () => {
    const wallet = await open('10'); const bet = input(wallet); const key = crypto.randomUUID();
    const original = await processor.execute(bet, key, context); expect(original.status).toBe('REJECTED');
    await processor.execute(input(wallet, 'WIN', '100'), crypto.randomUUID(), context);
    const before = await snapshot(wallet.id);
    expect(await processor.execute(bet, key, context)).toEqual({ ...original, idempotentReplay: true });
    expect(original.balance.amount).toBe('10.00'); expect(await snapshot(wallet.id)).toEqual(before);
  });
  test('pending-reference replay does not apply a now-available reference, reset its deadline, or add events', async () => {
    const wallet = await open(); const bet = input(wallet);
    const refund = { ...input(wallet, 'REFUND'), referenceExternalTransactionId: bet.externalTransactionId }; const key = crypto.randomUUID();
    const original = await processor.execute(refund, key, context); expect(original.status).toBe('PENDING_REFERENCE');
    const schedule = await fixture.client.query('SELECT reference_attempts,next_attempt_at,reference_expires_at FROM wagering.wager_transactions WHERE id=$1', [original.transactionId]);
    await processor.execute(bet, crypto.randomUUID(), context); const before = await snapshot(wallet.id);
    expect(await processor.execute(refund, key, context)).toEqual({ ...original, idempotentReplay: true });
    expect((await fixture.client.query('SELECT reference_attempts,next_attempt_at,reference_expires_at FROM wagering.wager_transactions WHERE id=$1', [original.transactionId])).rows).toEqual(schedule.rows);
    expect(await snapshot(wallet.id)).toEqual(before);
  });
  test('replays an auditably persisted permanent FAILED outcome without trying to execute it', async () => {
    const wallet = await open(); const bet = input(wallet); const key = crypto.randomUUID(); const request = prepareWagerRequest(bet, key);
    const tx = WagerTransaction.create({ ...request.payload, id: crypto.randomUUID(), idempotencyKey: key,
      payloadHash: request.payloadHash, money: Money.from(request.payload.money), createdAt: new Date() });
    tx.fail('PERMANENT_INFRASTRUCTURE_FAILURE');
    const row = newWagerRecord(tx);
    const saved = { transactionId: tx.id, status: 'FAILED' as const, failureCode: 'PERMANENT_INFRASTRUCTURE_FAILURE' as const, balance: wallet.balance };
    row.result = saved;
    await orm.em.fork().transactional(async (em) => { em.persist(em.create(WagerEntity, row)); });
    const before = await snapshot(wallet.id);
    expect(await processor.execute(bet, key, context)).toEqual({ ...saved, idempotentReplay: true });
    expect(await snapshot(wallet.id)).toEqual(before);
  });
  test('missing saved results fail closed rather than recomputing an accepted operation', async () => {
    const wallet = await open(); const refund = { ...input(wallet, 'REFUND'), referenceExternalTransactionId: 'missing' }; const key = crypto.randomUUID();
    const original = await processor.execute(refund, key, context);
    await fixture.client.query('UPDATE wagering.wager_transactions SET result=NULL WHERE id=$1', [original.transactionId]);
    const before = await snapshot(wallet.id);
    await expect(processor.execute(refund, key, context)).rejects.toHaveProperty('code', 'STORAGE_FAILURE');
    expect(await snapshot(wallet.id)).toEqual(before);
  });
  test('simultaneous identical requests through independent ORM instances converge on one saved outcome', async () => {
    const wallet = await open(); const bet = input(wallet); const key = crypto.randomUUID();
    const results = await Promise.all([processor, new ProcessWager(new PostgresWagerProcessingStore(otherOrm))]
      .map((instance) => instance.execute(bet, key, context)));
    expect(results.filter((result) => !result.idempotentReplay)).toHaveLength(1);
    expect(results.filter((result) => result.idempotentReplay)).toHaveLength(1);
    expect(results[0]!.transactionId).toBe(results[1]!.transactionId);
    expect(results.every((result) => result.balance.amount === '80.00')).toBe(true);
    expect(await snapshot(wallet.id)).toMatchObject({ balance: '80.00', version: 2, transactions: '2', ledger: '2' });
  });
  test('an aborted attempt does not reserve the key or prevent the exact request from succeeding later', async () => {
    const wallet = await open(); const bet = input(wallet); const key = crypto.randomUUID();
    await fixture.client.query(`CREATE FUNCTION wagering.test_abort_idempotency() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Injected outbox failure'; END; $$;
      CREATE TRIGGER test_abort_idempotency BEFORE INSERT ON wagering.outbox_messages
      FOR EACH ROW EXECUTE FUNCTION wagering.test_abort_idempotency()`);
    try {
      await expect(processor.execute(bet, key, context)).rejects.toHaveProperty('code', 'STORAGE_FAILURE');
      expect(await snapshot(wallet.id)).toMatchObject({ balance: '100.00', version: 1, transactions: '1', ledger: '1' });
    } finally {
      await fixture.client.query('DROP TRIGGER test_abort_idempotency ON wagering.outbox_messages; DROP FUNCTION wagering.test_abort_idempotency()');
    }
    const original = await processor.execute(bet, key, context);
    expect(original.idempotentReplay).toBe(false);
    expect(await processor.execute(bet, key, context)).toEqual({ ...original, idempotentReplay: true });
    expect(await snapshot(wallet.id)).toMatchObject({ balance: '80.00', version: 2, transactions: '2', ledger: '2' });
  });

  test.each([true, false])('resolves a real cross-wallet unique-constraint race (same key=%s) after rollback', async (sameKey) => {
    const first = await open(); const second = await open(); const external = crypto.randomUUID(); const key = crypto.randomUUID();
    const lockId = BigInt(`0x${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`).toString();
    await fixture.client.query(`CREATE FUNCTION wagering.test_identity_gate() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(TG_ARGV[0]::bigint); RETURN NEW; END; $$;
      CREATE TRIGGER test_identity_gate BEFORE INSERT ON wagering.wager_transactions
      FOR EACH ROW EXECUTE FUNCTION wagering.test_identity_gate('${lockId}')`);
    await fixture.client.query('SELECT pg_advisory_lock($1::bigint)', [lockId]);
    const calls = [processor, new ProcessWager(new PostgresWagerProcessingStore(otherOrm))].map((instance, index) => {
      const body = { ...input([first, second][index]!), externalTransactionId: external };
      return instance.execute(body, sameKey || index === 0 ? key : crypto.randomUUID(), context);
    });
    const settled = Promise.allSettled(calls);
    try {
      let blocked = false; const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        const activity = await fixture.client.query(`SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()
          AND application_name='wager-processor' AND wait_event_type='Lock'`);
        if (Number(activity.rows[0].count) === 2) { blocked = true; break; }
        await Bun.sleep(10);
      }
      expect(blocked).toBe(true); // Both requests passed preflight and reached insertion.
      await fixture.client.query('SELECT pg_advisory_unlock($1::bigint)', [lockId]);
      const results = await settled;
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason).toHaveProperty('code', sameKey ? 'IDEMPOTENCY_CONFLICT' : 'EXTERNAL_TRANSACTION_CONFLICT');
      const states = await Promise.all([snapshot(first.id), snapshot(second.id)]);
      expect(states.map((state) => state.balance).sort()).toEqual(['100.00', '80.00']);
      expect(states.map((state) => state.transactions).sort()).toEqual(['1', '2']);
      expect(states.map((state) => state.ledger).sort()).toEqual(['1', '2']);
      expect(states.map((state) => state.events.length).sort()).toEqual([2, 4]);
    } finally {
      await fixture.client.query('SELECT pg_advisory_unlock($1::bigint)', [lockId]);
      await settled;
      await fixture.client.query('DROP TRIGGER test_identity_gate ON wagering.wager_transactions; DROP FUNCTION wagering.test_identity_gate()');
    }
  });
});
