import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { fileURLToPath } from 'node:url';
import { createTestDatabase } from './test-database';
import { createOrm } from '../../src/shared/infrastructure/persistence/orm';
import { WalletService } from '../../src/modules/wallets/application/wallet-service';
import { PostgresWalletStore } from '../../src/modules/wallets/infrastructure/postgres-wallet-store';
import { ProcessWager } from '../../src/modules/wagering/application/process-wager';
import { PostgresWagerProcessingStore } from '../../src/modules/wagering/infrastructure/postgres-wager-processing-store';
import { ReferenceRetryWorker } from '../../src/modules/wagering/infrastructure/reference-retry-worker';

describe.skipIf(!process.env.TEST_DATABASE_URL)('Reference worker failure and race boundaries', () => {
  let fixture: Awaited<ReturnType<typeof createTestDatabase>>; let orm: MikroORM; let other: MikroORM;
  let processor: ProcessWager; let worker: ReferenceRetryWorker; let wallets: WalletService;
  beforeEach(async () => {
    fixture = await createTestDatabase(); orm = await createOrm(fixture.url); other = await createOrm(fixture.url);
    processor = new ProcessWager(new PostgresWagerProcessingStore(orm)); worker = new ReferenceRetryWorker(orm, processor);
    wallets = new WalletService(new PostgresWalletStore(orm));
  }, 30_000);
  afterEach(async () => {
    try {
      const audit = await fixture.client.query(`SELECT id FROM wagering.wallets w WHERE balance<0 OR balance<>(SELECT COALESCE(sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END),0) FROM wagering.wallet_ledger_entries WHERE wallet_id=w.id)`);
      expect(audit.rows).toEqual([]);
    } finally { try { await Promise.all([orm?.close(true), other?.close(true)]); } finally { await fixture?.dispose(); } }
  });
  const open = () => wallets.create(crypto.randomUUID(), { amount: '100', currency: 'BRL' });
  type TestWallet = Awaited<ReturnType<typeof open>>;
  function input(wallet: TestWallet, kind: string, externalTransactionId = crypto.randomUUID(), reference?: string) {
    return { providerId: 'hardening', externalTransactionId, playerId: wallet.playerId, walletId: wallet.id, roundId: 'round', gameId: 'game', kind,
      money: { amount: kind === 'LOSS' ? '0' : '20', currency: 'BRL' }, ...(reference ? { referenceExternalTransactionId: reference } : {}) };
  }
  const submit = (request: ReturnType<typeof input>) => processor.execute(request, request.externalTransactionId, { correlationId: request.walletId });
  const due = (id: string) => fixture.client.query('UPDATE wagering.wager_transactions SET next_attempt_at=clock_timestamp() WHERE id=$1', [id]);
  async function snapshot(walletId: string) {
    const wallet = (await fixture.client.query('SELECT balance,version FROM wagering.wallets WHERE id=$1', [walletId])).rows[0];
    const transactions = (await fixture.client.query('SELECT * FROM wagering.wager_transactions WHERE wallet_id=$1 ORDER BY id', [walletId])).rows;
    const ledger = (await fixture.client.query('SELECT * FROM wagering.wallet_ledger_entries WHERE wallet_id=$1 ORDER BY id', [walletId])).rows;
    const events = (await fixture.client.query('SELECT * FROM wagering.outbox_messages WHERE aggregate_id=$1 ORDER BY id', [walletId])).rows;
    return { wallet, transactions, ledger, events };
  }
  test('a future retry is left untouched even after its reference arrives', async () => {
    const wallet = await open(); const ref = crypto.randomUUID(); const pending = await submit(input(wallet, 'REFUND', undefined, ref));
    await submit(input(wallet, 'BET', ref));
    await fixture.client.query("UPDATE wagering.wager_transactions SET next_attempt_at=clock_timestamp()+interval '1 hour' WHERE id=$1", [pending.transactionId]);
    const before = await snapshot(wallet.id); expect(await worker.pollOnce()).toBe(false); expect(await snapshot(wallet.id)).toEqual(before);
  });
  for (const change of ['wallet', 'round', 'amount']) test(`late ${change} mismatch is rejected without reversal`, async () => {
    const wallet = await open(); const ref = crypto.randomUUID(); const pending = await submit(input(wallet, 'REFUND', undefined, ref));
    const target = input(change === 'wallet' ? await open() : wallet, 'BET', ref);
    if (change === 'round') target.roundId = 'different';
    if (change === 'amount') target.money.amount = '10';
    await submit(target); await due(pending.transactionId); await worker.pollOnce();
    const after = await snapshot(wallet.id); const row = after.transactions.find(x => x.id === pending.transactionId);
    expect(row).toMatchObject({ status: 'REJECTED', failure_code: 'REFERENCE_MISMATCH', reference_transaction_id: null, next_attempt_at: null });
    expect(after.ledger.filter(x => x.transaction_id === pending.transactionId)).toEqual([]);
    expect(after.events.filter(x => x.payload.data?.transactionId === pending.transactionId).map(x => x.event_type).sort()).toEqual(['WagerTransactionPendingReference', 'WagerTransactionRejected']);
  });
  test('LOSS continuation resolves its reference without creating a financial movement', async () => {
    const wallet = await open(); const ref = crypto.randomUUID(); const pending = await submit(input(wallet, 'LOSS', undefined, ref));
    await submit(input(wallet, 'BET', ref)); await due(pending.transactionId); await worker.pollOnce();
    const after = await snapshot(wallet.id);
    expect(after.wallet).toEqual({ balance: '80.00', version: 2 });
    expect(after.transactions.find(x => x.id === pending.transactionId)).toMatchObject({ status: 'PROCESSED', reference_attempts: 1 });
    expect(after.ledger).toHaveLength(2);
  });
  test('game identity is hashed but is not an additional reference constraint', async () => {
    const wallet = await open(); const ref = crypto.randomUUID(); const pending = await submit(input(wallet, 'REFUND', undefined, ref));
    await submit({ ...input(wallet, 'BET', ref), gameId: 'another-game' }); await due(pending.transactionId); await worker.pollOnce();
    expect((await snapshot(wallet.id)).transactions.find(x => x.id === pending.transactionId).status).toBe('PROCESSED');
  });
  test('long-lived missing references cap their next check at the stored absolute deadline', async () => {
    const wallet = await open(); const pending = await submit(input(wallet, 'REFUND', undefined, crypto.randomUUID()));
    await fixture.client.query(`UPDATE wagering.wager_transactions SET reference_attempts=100,
      reference_expires_at=clock_timestamp()+interval '30 seconds',next_attempt_at=clock_timestamp() WHERE id=$1`, [pending.transactionId]);
    const before = await snapshot(wallet.id); await worker.pollOnce(); const after = await snapshot(wallet.id);
    const original = before.transactions.find(x => x.id === pending.transactionId); const saved = after.transactions.find(x => x.id === pending.transactionId);
    expect(saved.reference_attempts).toBe(101); expect(saved.next_attempt_at).toEqual(original.reference_expires_at);
    expect(saved.reference_expires_at).toEqual(original.reference_expires_at); expect(saved.result).toEqual(original.result);
    expect(after.wallet).toEqual(before.wallet); expect(after.events).toEqual(before.events); expect(after.ledger).toEqual(before.ledger);
  });
  for (const transient of [true, false]) test(`a ${transient ? 'transient' : 'permanent'} deferred-commit failure preserves atomic reference recovery`, async () => {
    const wallet = await open(); const ref = crypto.randomUUID(); const request = input(wallet, 'REFUND', undefined, ref);
    const pending = await submit(request); await submit(input(wallet, 'BET', ref)); await due(pending.transactionId);
    const before = await snapshot(wallet.id);
    // Sequences survive rollback and prove that the failure reached deferred commit.
    await fixture.client.query(`CREATE SEQUENCE wagering.reference_fault_count;
      CREATE FUNCTION wagering.reference_commit_fault() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE n bigint; BEGIN
        n := nextval('wagering.reference_fault_count');
        IF ${transient ? 'n=1' : 'true'} THEN RAISE EXCEPTION 'injected commit failure' USING ERRCODE='${transient ? '40001' : 'P0001'}'; END IF;
        RETURN NEW; END $$;
      CREATE CONSTRAINT TRIGGER reference_commit_fault AFTER INSERT ON wagering.wallet_ledger_entries DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION wagering.reference_commit_fault()`);
    try {
      if (transient) expect(await worker.pollOnce()).toBe(true);
      else { await expect(worker.pollOnce()).rejects.toHaveProperty('code', 'STORAGE_FAILURE'); expect(await snapshot(wallet.id)).toEqual(before); }
      expect((await fixture.client.query('SELECT last_value FROM wagering.reference_fault_count')).rows[0].last_value).toBe(transient ? '2' : '1');
    } finally {
      await fixture.client.query('DROP TRIGGER reference_commit_fault ON wagering.wallet_ledger_entries; DROP FUNCTION wagering.reference_commit_fault(); DROP SEQUENCE wagering.reference_fault_count');
    }
    if (!transient) expect(await worker.pollOnce()).toBe(true);
    const after = await snapshot(wallet.id);
    expect(after.wallet).toEqual({ balance: '100.00', version: 3 }); expect(after.ledger).toHaveLength(3);
    expect(after.transactions.find(x => x.id === pending.transactionId)).toMatchObject({ status: 'PROCESSED', reference_attempts: 1 });
    expect(after.events.filter(x => x.payload.data?.transactionId === pending.transactionId)).toHaveLength(3);
  });
  test('two delayed refunds competing with a fresh refund produce exactly one credit', async () => {
    const wallet = await open(); const ref = crypto.randomUUID();
    const a = await submit(input(wallet, 'REFUND', undefined, ref)); const b = await submit(input(wallet, 'REFUND', undefined, ref));
    await submit(input(wallet, 'BET', ref)); await due(a.transactionId); await due(b.transactionId);
    const otherWorker = new ReferenceRetryWorker(other, new ProcessWager(new PostgresWagerProcessingStore(other)));
    const fresh = submit(input(wallet, 'REFUND', undefined, ref));
    await Promise.all([worker.pollOnce(), otherWorker.pollOnce(), fresh]);
    for (let i = 0; i < 3; i++) await worker.pollOnce();
    const after = await snapshot(wallet.id); const refunds = after.transactions.filter(x => x.kind === 'REFUND');
    expect(refunds.filter(x => x.status === 'PROCESSED')).toHaveLength(1);
    expect(refunds.filter(x => x.failure_code === 'ALREADY_REVERSED')).toHaveLength(2);
    expect(after.wallet).toEqual({ balance: '100.00', version: 3 }); expect(after.ledger).toHaveLength(3);
  });
  test('late rollback of a credit rechecks current funds and rejects rather than overdrawing', async () => {
    const wallet = await open(); const ref = crypto.randomUUID(); const pending = await submit(input(wallet, 'ROLLBACK', undefined, ref));
    await submit(input(wallet, 'WIN', ref));
    await submit({ ...input(wallet, 'BET'), money: { amount: '120', currency: 'BRL' } });
    await due(pending.transactionId); await worker.pollOnce();
    const after = await snapshot(wallet.id);
    expect(after.transactions.find(x => x.id === pending.transactionId)).toMatchObject({ status: 'REJECTED', failure_code: 'REVERSAL_INSUFFICIENT_FUNDS' });
    expect(after.wallet.balance).toBe('0.00'); expect(after.ledger).toHaveLength(3);
  });
  for (const point of ['before commit', 'after commit']) test(`reference process killed ${point} recovers without duplicate effects`, async () => {
    const wallet = await open(); const ref = crypto.randomUUID(); const request = input(wallet, 'REFUND', undefined, ref);
    const pending = await submit(request); await submit(input(wallet, 'BET', ref)); await due(pending.transactionId);
    const before = await snapshot(wallet.id);
    let ready!: (pid: number) => void; const started = new Promise<number>(resolve => { ready = resolve; });
    let completed!: () => void; const committed = new Promise<void>(resolve => { completed = resolve; });
    let beforeCommit!: () => void; const flushed = new Promise<void>(resolve => { beforeCommit = resolve; });
    const child = Bun.spawn([process.execPath, fileURLToPath(new URL('../recovery/fixtures/reference-child.ts', import.meta.url))], {
      env: { ...process.env, TEST_WORKER_DATABASE_URL: fixture.url, TEST_CRASH_POINT: point }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe',
      ipc: (reply: { type: string; databasePid: number }) => { if (reply.type === 'ready') ready(reply.databasePid); else if (reply.type === 'completed') completed(); else if (reply.type === 'beforeCommit') beforeCommit(); },
    });
    const stderr = new Response(child.stderr).text(); let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Reference child checkpoint timeout')), 8000); });
    const exited = child.exited.then(code => { throw new Error(`Reference child exited unexpectedly: ${code}`); });
    try {
      const pid = await Promise.race([started, deadline, exited]); child.send({ type: 'poll' });
      if (point === 'before commit') {
        await Promise.race([flushed, deadline, exited]); expect(await snapshot(wallet.id)).toEqual(before);
      } else await Promise.race([committed, deadline, exited]);
      child.kill(); await child.exited;
      let disconnected = false;
      for (let i = 0; i < 100; i++) {
        if ((await fixture.client.query('SELECT pid FROM pg_stat_activity WHERE pid=$1', [pid])).rowCount === 0) { disconnected = true; break; }
        await Bun.sleep(15);
      }
      expect(disconnected).toBe(true);
      if (point === 'before commit') expect(await snapshot(wallet.id)).toEqual(before);
    } finally {
      clearTimeout(timer); if (child.exitCode === null) child.kill(); await child.exited; await stderr;
    }
    const committedState = await snapshot(wallet.id);
    const replacement = new ReferenceRetryWorker(other, new ProcessWager(new PostgresWagerProcessingStore(other)));
    expect(await replacement.pollOnce()).toBe(point === 'before commit');
    const final = await snapshot(wallet.id);
    expect(final.wallet).toEqual({ balance: '100.00', version: 3 }); expect(final.ledger).toHaveLength(3);
    expect(final.transactions.find(x => x.id === pending.transactionId)).toMatchObject({ status: 'PROCESSED', reference_attempts: 1 });
    if (point === 'after commit') expect(final).toEqual(committedState);
    expect((await submit(request)).transactionId).toBe(pending.transactionId);
  }, 15_000);
});
