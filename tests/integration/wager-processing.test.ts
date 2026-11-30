import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { createTestDatabase } from './test-database';
import { createOrm } from '../../src/shared/infrastructure/persistence/orm';
import { WalletService } from '../../src/modules/wallets/application/wallet-service';
import { PostgresWalletStore } from '../../src/modules/wallets/infrastructure/postgres-wallet-store';
import { ProcessWager } from '../../src/modules/wagering/application/process-wager';
import { PostgresWagerProcessingStore } from '../../src/modules/wagering/infrastructure/postgres-wager-processing-store';
import type { SubmissionResponse } from '../../src/modules/wagering/application/processing-result';

describe.skipIf(!process.env.TEST_DATABASE_URL)('Atomic PostgreSQL wager processing', () => {
  let fixture: Awaited<ReturnType<typeof createTestDatabase>>;
  let orm: MikroORM;
  let otherOrm: MikroORM;
  let wallets: WalletService;
  let processor: ProcessWager;
  let otherProcessor: ProcessWager;
  beforeAll(async () => {
    fixture = await createTestDatabase();
    orm = await createOrm(fixture.url);
    otherOrm = await createOrm(fixture.url);
    wallets = new WalletService(new PostgresWalletStore(orm));
    processor = new ProcessWager(new PostgresWagerProcessingStore(orm));
    otherProcessor = new ProcessWager(new PostgresWagerProcessingStore(otherOrm));
  }, 30_000);
  afterAll(async () => {
    try { await Promise.all([orm?.close(true), otherOrm?.close(true)]); }
    finally { await fixture?.dispose(); }
  });
  const open = (amount = '100') => wallets.create(crypto.randomUUID(), { amount, currency: 'BRL' });
  type TestWallet = Awaited<ReturnType<typeof open>>;
  function request(wallet: TestWallet, kind: string, amount: string, reference?: string) {
    const externalTransactionId = crypto.randomUUID();
    return { providerId: 'provider-a', externalTransactionId, playerId: wallet.playerId, walletId: wallet.id,
      roundId: 'round', gameId: 'game', kind, money: { amount, currency: 'BRL' },
      ...(reference === undefined ? {} : { referenceExternalTransactionId: reference }) };
  }
  async function submit(wallet: TestWallet, kind: string, amount: string, reference?: string) {
    const input = request(wallet, kind, amount, reference);
    const response = await processor.execute(input, `provider-a:${input.externalTransactionId}`, { correlationId: wallet.id });
    return { ...response, externalId: input.externalTransactionId };
  }
  async function inspect(walletId: string) {
    const wallet = await fixture.client.query(`SELECT w.balance,w.version,w.updated_at,
      w.balance=(SELECT COALESCE(sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END),0)
        FROM wagering.wallet_ledger_entries WHERE wallet_id=w.id) AS consistent
      FROM wagering.wallets w WHERE w.id=$1`, [walletId]);
    expect(wallet.rows[0].consistent).toBe(true);
    return wallet.rows[0] as { balance: string; version: number; updated_at: Date; consistent: boolean };
  }
  async function count(table: string, walletId: string) {
    const column = table === 'outbox_messages' ? 'aggregate_id' : 'wallet_id';
    return (await fixture.client.query(`SELECT count(*) FROM wagering.${table} WHERE ${column}=$1`, [walletId])).rows[0].count as string;
  }
  async function events(transactionId: string) {
    return (await fixture.client.query(`SELECT event_type,published_at FROM wagering.outbox_messages
      WHERE payload->'data'->>'transactionId'=$1 ORDER BY event_type`, [transactionId])).rows;
  }

  test('processes bets, wins, loss, refund, and each supported rollback target atomically', async () => {
    const wallet = await open();
    const bet = await submit(wallet, 'BET', '20');
    const win = await submit(wallet, 'WIN', '30', bet.externalId);
    const loss = await submit(wallet, 'LOSS', '0', bet.externalId);
    const refund = await submit(wallet, 'REFUND', '20', bet.externalId);
    const rollbackWin = await submit(wallet, 'ROLLBACK', '30', win.externalId);
    const rollbackRefund = await submit(wallet, 'ROLLBACK', '20', refund.externalId);
    const rollbackBet = await submit(wallet, 'ROLLBACK', '20', bet.externalId);
    expect([bet, win, loss, refund, rollbackWin, rollbackRefund, rollbackBet].every((result) => result.status === 'PROCESSED')).toBe(true);
    expect(bet.balance.amount).toBe('80.00'); expect(win.balance.amount).toBe('110.00');
    expect(refund.balance.amount).toBe('130.00'); expect(rollbackRefund.balance.amount).toBe('80.00');
    expect(await inspect(wallet.id)).toMatchObject({ balance: '100.00', version: 7 });
    expect(await count('wallet_ledger_entries', wallet.id)).toBe('7');
    const stored = await fixture.client.query('SELECT result,status,processed_at,reference_transaction_id FROM wagering.wager_transactions WHERE id=$1', [rollbackBet.transactionId]);
    expect(stored.rows[0].result).toEqual({ transactionId: rollbackBet.transactionId, status: 'PROCESSED', balance: rollbackBet.balance });
    expect(stored.rows[0].reference_transaction_id).toBe(bet.transactionId);
    expect(stored.rows[0].processed_at).not.toBeNull();
    expect((await events(bet.transactionId)).map((event) => event.event_type)).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
    expect((await events(loss.transactionId)).map((event) => event.event_type)).toEqual(['WagerTransactionProcessed']);
    expect((await events(bet.transactionId)).every((event) => event.published_at === null)).toBe(true);
  });
  test('persists business rejection without a ledger entry or wallet version/timestamp change', async () => {
    const wallet = await open('10'); const before = await inspect(wallet.id);
    const result = await submit(wallet, 'BET', '20');
    expect(result).toHaveProperty('failureCode', 'INSUFFICIENT_FUNDS');
    expect(result.status).toBe('REJECTED');
    expect(await inspect(wallet.id)).toEqual(before);
    expect(await count('wallet_ledger_entries', wallet.id)).toBe('1');
    const saved = await fixture.client.query('SELECT result,failure_code,processed_at FROM wagering.wager_transactions WHERE id=$1', [result.transactionId]);
    expect(saved.rows[0].failure_code).toBe('INSUFFICIENT_FUNDS'); expect(saved.rows[0].processed_at).toBeNull();
    expect(saved.rows[0].result.failureCode).toBe('INSUFFICIENT_FUNDS');
    expect((await events(result.transactionId)).map((event) => event.event_type)).toEqual(['WagerTransactionRejected']);
  });
  test('persists missing reference, absolute retry deadline, and event without moving money', async () => {
    const wallet = await open(); const before = await inspect(wallet.id);
    const result = await submit(wallet, 'REFUND', '20', 'not-yet-delivered');
    expect(result.status).toBe('PENDING_REFERENCE'); expect(await inspect(wallet.id)).toEqual(before);
    const saved = await fixture.client.query(`SELECT result,reference_attempts,
      next_attempt_at-created_at AS delay, reference_expires_at-created_at AS ttl
      FROM wagering.wager_transactions WHERE id=$1`, [result.transactionId]);
    expect(saved.rows[0].result.status).toBe('PENDING_REFERENCE'); expect(saved.rows[0].reference_attempts).toBe(0);
    expect(saved.rows[0].delay.seconds).toBe(1); expect(saved.rows[0].ttl.days).toBe(1);
    expect(await count('wallet_ledger_entries', wallet.id)).toBe('1');
    expect((await events(result.transactionId)).map((event) => event.event_type)).toEqual(['WagerTransactionPendingReference']);
  });
  test('two independent ORM instances serialize bets competing for one wallet balance', async () => {
    const wallet = await open();
    const inputs = [request(wallet, 'BET', '80'), request(wallet, 'BET', '80')];
    const results = await Promise.all(inputs.map((input, index) => [processor, otherProcessor][index]!.execute(
      input, `provider-a:${input.externalTransactionId}`, { correlationId: wallet.id })));
    expect(results.filter((result) => result.status === 'PROCESSED')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'REJECTED')).toHaveLength(1);
    expect(results.find((result) => result.status === 'REJECTED')).toHaveProperty('failureCode', 'INSUFFICIENT_FUNDS');
    expect(await inspect(wallet.id)).toMatchObject({ balance: '20.00', version: 2 });
    const debits = await fixture.client.query("SELECT count(*) FROM wagering.wallet_ledger_entries WHERE wallet_id=$1 AND direction='DEBIT'", [wallet.id]);
    expect(debits.rows[0].count).toBe('1');
  });
  test('serializes two refunds against the same reference into one success and one rejection', async () => {
    const wallet = await open(); const bet = await submit(wallet, 'BET', '20');
    const results = await Promise.all([processor, otherProcessor].map((instance) => {
      const input = request(wallet, 'REFUND', '20', bet.externalId);
      return instance.execute(input, `provider-a:${input.externalTransactionId}`, { correlationId: wallet.id });
    }));
    expect(results.filter((result) => result.status === 'PROCESSED')).toHaveLength(1);
    expect(results.find((result) => result.status === 'REJECTED')).toHaveProperty('failureCode', 'ALREADY_REVERSED');
    expect(await inspect(wallet.id)).toMatchObject({ balance: '100.00', version: 3 });
  });
  test('a locked wallet does not block processing a different wallet', async () => {
    const locked = await open(); const independent = await open();
    await fixture.client.query('BEGIN');
    await fixture.client.query('SELECT id FROM wagering.wallets WHERE id=$1 FOR UPDATE', [locked.id]);
    let waiting: Promise<SubmissionResponse> | undefined;
    try {
      const input = request(locked, 'BET', '20');
      waiting = processor.execute(input, `provider-a:${input.externalTransactionId}`, { correlationId: locked.id });
      // Observe the real database lock wait rather than depending on a timing-only assertion.
      const deadline = Date.now() + 1500; let blocked = false;
      while (Date.now() < deadline) {
        const activity = await fixture.client.query(`SELECT count(*) FROM pg_stat_activity
          WHERE datname=current_database() AND application_name='wager-processor' AND wait_event_type='Lock'`);
        if (activity.rows[0].count !== '0') { blocked = true; break; }
        await Bun.sleep(10);
      }
      expect(blocked).toBe(true);
      const independentInput = request(independent, 'BET', '20');
      const response = await otherProcessor.execute(independentInput, `provider-a:${independentInput.externalTransactionId}`, { correlationId: independent.id });
      expect(response.status).toBe('PROCESSED');
    } finally { await fixture.client.query('ROLLBACK'); if (waiting) await waiting; }
    expect(await inspect(locked.id)).toMatchObject({ balance: '80.00' });
    expect(await inspect(independent.id)).toMatchObject({ balance: '80.00' });
  });
  test('a persistently locked wallet exhausts bounded waits without partial writes', async () => {
    const wallet = await open();
    await fixture.client.query('BEGIN');
    await fixture.client.query('SELECT id FROM wagering.wallets WHERE id=$1 FOR UPDATE', [wallet.id]);
    try {
      await expect(submit(wallet, 'BET', '20')).rejects.toHaveProperty('code', 'STORAGE_UNAVAILABLE');
    } finally { await fixture.client.query('ROLLBACK'); }
    expect(await inspect(wallet.id)).toMatchObject({ balance: '100.00', version: 1 });
    expect(await count('wager_transactions', wallet.id)).toBe('1');
    expect(await count('wallet_ledger_entries', wallet.id)).toBe('1');
    expect(await count('outbox_messages', wallet.id)).toBe('2');
  }, 15_000);
  test('rejects cross-wallet references without linking a foreign ledger or changing either balance', async () => {
    const first = await open(); const second = await open();
    const bet = await submit(first, 'BET', '20');
    const result = await submit(second, 'REFUND', '20', bet.externalId);
    expect(result).toHaveProperty('failureCode', 'REFERENCE_MISMATCH');
    expect(await inspect(first.id)).toMatchObject({ balance: '80.00', version: 2 });
    expect(await inspect(second.id)).toMatchObject({ balance: '100.00', version: 1 });
    expect(await count('wallet_ledger_entries', second.id)).toBe('1');
    const saved = await fixture.client.query('SELECT reference_transaction_id,failure_code FROM wagering.wager_transactions WHERE id=$1', [result.transactionId]);
    expect(saved.rows[0]).toEqual({ reference_transaction_id: null, failure_code: 'REFERENCE_MISMATCH' });
  });

  async function installFailure(table: string, event: string, deferred = false, body = "RAISE EXCEPTION 'Injected failure';") {
    await fixture.client.query(`CREATE FUNCTION wagering.test_fail_processing() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN ${body} RETURN NEW; END; $$;
      CREATE ${deferred ? 'CONSTRAINT ' : ''}TRIGGER test_fail_processing ${deferred ? 'AFTER' : 'BEFORE'} ${event} ON wagering.${table}
      ${deferred ? 'DEFERRABLE INITIALLY DEFERRED' : ''} FOR EACH ROW EXECUTE FUNCTION wagering.test_fail_processing()`);
  }
  async function removeFailure(table: string) {
    await fixture.client.query(`DROP TRIGGER test_fail_processing ON wagering.${table}; DROP FUNCTION wagering.test_fail_processing()`);
  }
  test.each([
    { table: 'wager_transactions', event: 'INSERT', deferred: false },
    { table: 'wallets', event: 'UPDATE', deferred: false },
    { table: 'wallet_ledger_entries', event: 'INSERT', deferred: false },
    { table: 'outbox_messages', event: 'INSERT', deferred: false },
    { table: 'wallet_ledger_entries', event: 'INSERT', deferred: true },
  ])('rolls back every financial record after failure in $table (deferred=$deferred)', async ({ table, event, deferred }) => {
    const wallet = await open(); const before = await inspect(wallet.id);
    const beforeEvents = await count('outbox_messages', wallet.id);
    await fixture.client.query('CREATE SEQUENCE wagering.test_failure_reached');
    await installFailure(table, event, deferred,
      "PERFORM nextval('wagering.test_failure_reached'); RAISE EXCEPTION 'Injected failure';");
    try {
      await expect(submit(wallet, 'BET', '20')).rejects.toHaveProperty('code', 'STORAGE_FAILURE');
      expect((await fixture.client.query('SELECT is_called FROM wagering.test_failure_reached')).rows[0].is_called).toBe(true);
      expect(await inspect(wallet.id)).toEqual(before);
      expect(await count('wager_transactions', wallet.id)).toBe('1');
      expect(await count('wallet_ledger_entries', wallet.id)).toBe('1');
      expect(await count('outbox_messages', wallet.id)).toBe(beforeEvents);
    } finally { await removeFailure(table); await fixture.client.query('DROP SEQUENCE wagering.test_failure_reached'); }
  });
  test('retries a complete rolled-back SQL transaction and commits its effects once', async () => {
    const wallet = await open();
    await fixture.client.query('CREATE SEQUENCE wagering.test_processing_attempts');
    await installFailure('wager_transactions', 'INSERT', false,
      "IF nextval('wagering.test_processing_attempts') < 3 THEN RAISE EXCEPTION USING ERRCODE='40001', MESSAGE='Injected serialization failure'; END IF;");
    try {
      const response = await submit(wallet, 'BET', '20');
      expect(response.status).toBe('PROCESSED');
      expect((await fixture.client.query('SELECT last_value FROM wagering.test_processing_attempts')).rows[0].last_value).toBe('3');
      expect(await inspect(wallet.id)).toMatchObject({ balance: '80.00', version: 2 });
      expect(await count('wager_transactions', wallet.id)).toBe('2');
      expect(await count('wallet_ledger_entries', wallet.id)).toBe('2');
      expect((await events(response.transactionId))).toHaveLength(2);
    } finally { await removeFailure('wager_transactions'); await fixture.client.query('DROP SEQUENCE wagering.test_processing_attempts'); }
  });
  test('exhausted SQL retries return a transient failure with no FAILED record or financial effects', async () => {
    const wallet = await open();
    await fixture.client.query('CREATE SEQUENCE wagering.test_processing_attempts');
    await installFailure('wager_transactions', 'INSERT', false,
      "PERFORM nextval('wagering.test_processing_attempts'); RAISE EXCEPTION USING ERRCODE='40001', MESSAGE='Injected serialization failure';");
    try {
      await expect(submit(wallet, 'BET', '20')).rejects.toHaveProperty('code', 'STORAGE_UNAVAILABLE');
      expect((await fixture.client.query('SELECT last_value FROM wagering.test_processing_attempts')).rows[0].last_value).toBe('3');
      expect(await inspect(wallet.id)).toMatchObject({ balance: '100.00', version: 1 });
      expect(await count('wager_transactions', wallet.id)).toBe('1');
      expect(await count('wallet_ledger_entries', wallet.id)).toBe('1');
      expect(await count('outbox_messages', wallet.id)).toBe('2');
    } finally { await removeFailure('wager_transactions'); await fixture.client.query('DROP SEQUENCE wagering.test_processing_attempts'); }
  });
  test('identity collisions fail closed without another debit while replay is deferred to Step 4', async () => {
    const wallet = await open(); const input = request(wallet, 'BET', '20');
    const key = `provider-a:${input.externalTransactionId}`;
    await processor.execute(input, key, { correlationId: wallet.id });
    await expect(processor.execute(input, key, { correlationId: wallet.id })).rejects.toHaveProperty('code', 'STORAGE_UNAVAILABLE');
    expect(await inspect(wallet.id)).toMatchObject({ balance: '80.00', version: 2 });
    expect(await count('wager_transactions', wallet.id)).toBe('2');
    expect(await count('wallet_ledger_entries', wallet.id)).toBe('2');
    expect(await count('outbox_messages', wallet.id)).toBe('4');
  });
});
