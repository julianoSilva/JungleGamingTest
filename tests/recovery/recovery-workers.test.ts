import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { MikroORM } from '@mikro-orm/postgresql';
import { createRecoveryFixture } from './recovery-fixture';
import { createOrm } from '../../src/shared/infrastructure/persistence/orm';
import { WalletService } from '../../src/modules/wallets/application/wallet-service';
import { PostgresWalletStore } from '../../src/modules/wallets/infrastructure/postgres-wallet-store';
import { ProcessWager } from '../../src/modules/wagering/application/process-wager';
import { PostgresWagerProcessingStore } from '../../src/modules/wagering/infrastructure/postgres-wager-processing-store';
import { ReferenceRetryWorker } from '../../src/modules/wagering/infrastructure/reference-retry-worker';
import { OutboxPublisher } from '../../src/modules/wagering/infrastructure/outbox-publisher';
import { fileURLToPath } from 'node:url';

describe.skipIf(!process.env.TEST_DATABASE_URL || !process.env.TEST_SQS_ENDPOINT)('Durable recovery workers', () => {
  let fixture: Awaited<ReturnType<typeof createRecoveryFixture>>;
  let orm: MikroORM; let other: MikroORM; let wallets: WalletService; let processor: ProcessWager;
  beforeAll(async () => {
    fixture = await createRecoveryFixture(); orm = await createOrm(fixture.url); other = await createOrm(fixture.url);
    wallets = new WalletService(new PostgresWalletStore(orm)); processor = new ProcessWager(new PostgresWagerProcessingStore(orm));
  }, 30_000);
  afterAll(async () => { try { await Promise.all([orm?.close(true), other?.close(true)]); } finally { await fixture?.dispose(); } });
  const open = () => wallets.create(crypto.randomUUID(), { amount: '100', currency: 'BRL' });
  type TestWallet = Awaited<ReturnType<typeof open>>;
  function input(wallet: TestWallet, kind: string, externalTransactionId = crypto.randomUUID(), reference?: string) {
    return { providerId: 'provider', externalTransactionId, playerId: wallet.playerId, walletId: wallet.id,
      roundId: 'round', gameId: 'game', kind, money: { amount: '20', currency: 'BRL' },
      ...(reference ? { referenceExternalTransactionId: reference } : {}) };
  }
  const submit = (request: ReturnType<typeof input>) => processor.execute(request, request.externalTransactionId, { correlationId: request.walletId });
  const worker = () => new ReferenceRetryWorker(orm, processor);
  async function due(id: string) {
    await fixture.client.query('UPDATE wagering.wager_transactions SET next_attempt_at=clock_timestamp() WHERE id=$1', [id]);
  }
  async function row(id: string) { return (await fixture.client.query('SELECT * FROM wagering.wager_transactions WHERE id=$1', [id])).rows[0]; }
  async function balance(id: string) {
    const result = (await fixture.client.query(`SELECT balance, balance=(SELECT COALESCE(sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END),0)
      FROM wagering.wallet_ledger_entries WHERE wallet_id=w.id) AS consistent FROM wagering.wallets w WHERE id=$1`, [id])).rows[0];
    expect(result.consistent).toBe(true); return result.balance;
  }
  test('two workers resume the original refund once, and replay returns its terminal result', async () => {
    const wallet = await open(); const reference = crypto.randomUUID(); const request = input(wallet, 'REFUND', undefined, reference);
    const pending = await submit(request); expect(pending.status).toBe('PENDING_REFERENCE');
    await submit(input(wallet, 'BET', reference)); await due(pending.transactionId);
    await Promise.all([worker().pollOnce(), new ReferenceRetryWorker(other, processor).pollOnce()]);
    const replay = await submit(request); expect(replay).toMatchObject({ transactionId: pending.transactionId, status: 'PROCESSED', balance: { amount: '100.00' } });
    expect(await balance(wallet.id)).toBe('100.00');
    expect((await fixture.client.query('SELECT count(*) FROM wagering.wallet_ledger_entries WHERE transaction_id=$1', [pending.transactionId])).rows[0].count).toBe('1');
    expect(await worker().pollOnce()).toBe(false);
  });
  for (const kind of ['WIN', 'ROLLBACK']) test(`out-of-order ${kind} resumes through the shared business decisions`, async () => {
    const wallet = await open(); const reference = crypto.randomUUID(); const request = input(wallet, kind, undefined, reference);
    const pending = await submit(request); await submit(input(wallet, 'BET', reference)); await due(pending.transactionId);
    await worker().pollOnce(); expect((await submit(request)).status).toBe('PROCESSED'); expect(await balance(wallet.id)).toBe('100.00');
  });
  test('a rejected reference becomes a durable business rejection', async () => {
    const wallet = await wallets.create(crypto.randomUUID(), { amount: '0', currency: 'BRL' });
    const reference = crypto.randomUUID(); const pending = await submit(input(wallet, 'REFUND', undefined, reference));
    await submit(input(wallet, 'BET', reference)); await due(pending.transactionId); await worker().pollOnce();
    expect(await row(pending.transactionId)).toMatchObject({ status: 'REJECTED', failure_code: 'REFERENCE_NOT_PROCESSED' });
    expect(await balance(wallet.id)).toBe('0.00');
  });
  test('a locked wallet does not block recovery for another wallet', async () => {
    const locked = await open(); const free = await open();
    const a = await submit(input(locked, 'REFUND', undefined, crypto.randomUUID()));
    const reference = crypto.randomUUID(); const b = await submit(input(free, 'REFUND', undefined, reference));
    await submit(input(free, 'BET', reference)); await due(a.transactionId); await due(b.transactionId);
    await fixture.client.query('BEGIN');
    try {
      await fixture.client.query('SELECT id FROM wagering.wallets WHERE id=$1 FOR UPDATE', [locked.id]);
      expect(await worker().pollOnce()).toBe(true);
    } finally { await fixture.client.query('ROLLBACK'); }
    expect(await row(a.transactionId)).toMatchObject({ status: 'PENDING_REFERENCE', reference_attempts: 0 });
    expect((await row(b.transactionId)).status).toBe('PROCESSED');
    await fixture.client.query('UPDATE wagering.wager_transactions SET next_attempt_at=reference_expires_at WHERE id=$1', [a.transactionId]);
  });
  test('missing references retain the original balance, deadline, and single pending event', async () => {
    const wallet = await open(); const pending = await submit(input(wallet, 'ROLLBACK', undefined, crypto.randomUUID()));
    const before = await row(pending.transactionId); await submit(input(wallet, 'BET')); await due(pending.transactionId);
    expect(await worker().pollOnce()).toBe(true);
    const after = await row(pending.transactionId);
    expect(after.reference_attempts).toBe(1); expect(after.result).toEqual(before.result);
    expect(after.reference_expires_at).toEqual(before.reference_expires_at);
    expect(after.next_attempt_at.getTime() - Date.now()).toBeGreaterThan(1000);
    expect((await fixture.client.query(`SELECT count(*) FROM wagering.outbox_messages WHERE event_type='WagerTransactionPendingReference'
      AND payload->'data'->>'transactionId'=$1`, [pending.transactionId])).rows[0].count).toBe('1');
    // Keep this test's pending row out of subsequent polls.
    await fixture.client.query("UPDATE wagering.wager_transactions SET next_attempt_at=reference_expires_at WHERE id=$1", [pending.transactionId]);
  });
  test('expiry wins even when the reference arrived, with no financial movement', async () => {
    const wallet = await open(); const reference = crypto.randomUUID(); const pending = await submit(input(wallet, 'REFUND', undefined, reference));
    await submit(input(wallet, 'BET', reference));
    await fixture.client.query("UPDATE wagering.wager_transactions SET reference_expires_at=clock_timestamp()-interval '1 second', next_attempt_at=clock_timestamp() WHERE id=$1", [pending.transactionId]);
    await worker().pollOnce(); expect(await row(pending.transactionId)).toMatchObject({ status: 'REJECTED', failure_code: 'REFERENCE_EXPIRED' });
    expect(await balance(wallet.id)).toBe('80.00');
  });
  test('outbox failure rolls back reference status, attempts, ledger and balance', async () => {
    const wallet = await open(); const reference = crypto.randomUUID(); const pending = await submit(input(wallet, 'REFUND', undefined, reference));
    await submit(input(wallet, 'BET', reference)); await due(pending.transactionId);
    await fixture.client.query(`CREATE FUNCTION wagering.fail_recovery_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.payload->'data'->>'transactionId'='${pending.transactionId}' AND NEW.event_type='WagerTransactionProcessed' THEN RAISE EXCEPTION 'test fault'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER fail_recovery_event BEFORE INSERT ON wagering.outbox_messages FOR EACH ROW EXECUTE FUNCTION wagering.fail_recovery_event()`);
    try { await expect(worker().pollOnce()).rejects.toThrow(); }
    finally { await fixture.client.query('DROP TRIGGER fail_recovery_event ON wagering.outbox_messages; DROP FUNCTION wagering.fail_recovery_event()'); }
    expect(await row(pending.transactionId)).toMatchObject({ status: 'PENDING_REFERENCE', reference_attempts: 0 });
    expect(await balance(wallet.id)).toBe('80.00'); await worker().pollOnce(); expect(await balance(wallet.id)).toBe('100.00');
  });
  async function isolateOutbox() {
    await fixture.client.query('UPDATE wagering.outbox_messages SET published_at=clock_timestamp(),lease_token=NULL,leased_until=NULL WHERE published_at IS NULL');
    await open();
    return (await fixture.client.query('SELECT * FROM wagering.outbox_messages WHERE published_at IS NULL ORDER BY occurred_at,id')).rows;
  }
  test('concurrent publishers claim committed events and preserve their exact envelopes', async () => {
    const rows = await isolateOutbox(); const a = new OutboxPublisher(orm, fixture.sqs, fixture.eventsUrl); const b = new OutboxPublisher(other, fixture.sqs, fixture.eventsUrl);
    const results = await Promise.all([a.pollOnce(), b.pollOnce()]); expect(results.filter(x => x === 'published').length).toBe(rows.length);
    expect(await a.pollOnce()).toBe('idle');
    const received = await fixture.sqs.send(new ReceiveMessageCommand({ QueueUrl: fixture.eventsUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 1 }));
    const bodies = (received.Messages ?? []).map(x => JSON.parse(x.Body!));
    for (const row of rows) expect(bodies).toContainEqual(row.payload);
    expect((await fixture.client.query('SELECT count(*) FROM wagering.outbox_messages WHERE published_at IS NULL')).rows[0].count).toBe('0');
  });
  test('broker failure persists backoff; expired claims are reclaimed after restart', async () => {
    const rows = await isolateOutbox();
    const failing = new SQSClient({ region: 'us-east-1', endpoint: fixture.endpoint, credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, maxAttempts: 1 });
    failing.middlewareStack.add(() => async () => { throw new Error('broker unavailable'); }, { step: 'initialize', name: 'failSend' });
    try { expect(await new OutboxPublisher(orm, failing, fixture.eventsUrl).pollOnce()).toBe('retry'); } finally { failing.destroy(); }
    const failed = (await fixture.client.query('SELECT * FROM wagering.outbox_messages WHERE id=$1', [rows[0].id])).rows[0];
    expect(failed.attempts).toBe(1); expect(failed.published_at).toBeNull(); expect(failed.lease_token).toBeNull(); expect(failed.next_attempt_at).toBeInstanceOf(Date);
    await fixture.client.query("UPDATE wagering.outbox_messages SET next_attempt_at=NULL,lease_token=$1,leased_until=clock_timestamp()-interval '1 second' WHERE published_at IS NULL", [crypto.randomUUID()]);
    const restarted = new OutboxPublisher(other, fixture.sqs, fixture.eventsUrl);
    for (const _ of rows) expect(await restarted.pollOnce()).toBe('published');
  });
  test('a stale publisher cannot complete or clear a replacement lease after an uncertain send', async () => {
    const rows = await isolateOutbox(); let sent!: () => void; const reached = new Promise<void>(resolve => { sent = resolve; });
    let resume!: () => void; const gate = new Promise<void>(resolve => { resume = resolve; });
    const delayed = new SQSClient({ region: 'us-east-1', endpoint: fixture.endpoint, credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, maxAttempts: 1 });
    delayed.middlewareStack.add(next => async args => { const result = await next(args); sent(); await gate; return result; }, { step: 'initialize', name: 'holdConfirmation' });
    const old = new OutboxPublisher(orm, delayed, fixture.eventsUrl).pollOnce();
    try {
      await reached;
      const claimed = (await fixture.client.query('SELECT * FROM wagering.outbox_messages WHERE lease_token IS NOT NULL')).rows[0];
      expect(claimed.published_at).toBeNull(); expect(rows.map(x => x.id)).toContain(claimed.id);
      await fixture.client.query("UPDATE wagering.outbox_messages SET leased_until=clock_timestamp()-interval '1 second' WHERE id=$1", [claimed.id]);
      expect(await new OutboxPublisher(other, fixture.sqs, fixture.eventsUrl).pollOnce()).toBe('published');
      resume(); expect(await old).toBe('superseded');
      const published = (await fixture.client.query('SELECT * FROM wagering.outbox_messages WHERE id=$1', [claimed.id])).rows[0];
      expect(published.published_at).toBeInstanceOf(Date); expect(published.attempts).toBe(0); expect(published.lease_token).toBeNull();
    } finally { resume(); await old; delayed.destroy(); }
  }, 15_000);
  for (const point of ['claimed', 'sent']) test(`process death after ${point} leaves a recoverable event with its original ID`, async () => {
    const rows = await isolateOutbox();
    let checkpoint!: () => void;
    const reached = new Promise<void>(resolve => { checkpoint = resolve; });
    const child = Bun.spawn([process.execPath, fileURLToPath(new URL('./fixtures/outbox-child.ts', import.meta.url))], {
      env: { ...process.env, TEST_WORKER_DATABASE_URL: fixture.url, TEST_SQS_ENDPOINT: fixture.endpoint,
        TEST_EVENTS_QUEUE_URL: fixture.eventsUrl, TEST_CRASH_POINT: point },
      stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', ipc: () => checkpoint(),
    });
    const stderr = new Response(child.stderr).text();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([reached, child.exited.then(code => { throw new Error(`Publisher exited: ${code}`); }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Publisher checkpoint timeout')), 10_000); })]);
      const claimed = (await fixture.client.query('SELECT * FROM wagering.outbox_messages WHERE lease_token IS NOT NULL')).rows[0];
      expect(claimed.published_at).toBeNull(); expect(rows.map(x => x.id)).toContain(claimed.id);
      child.kill(); await child.exited;
      await fixture.client.query("UPDATE wagering.outbox_messages SET leased_until=clock_timestamp()-interval '1 second' WHERE id=$1", [claimed.id]);
      expect(await new OutboxPublisher(other, fixture.sqs, fixture.eventsUrl).pollOnce()).toBe('published');
      const saved = (await fixture.client.query('SELECT * FROM wagering.outbox_messages WHERE id=$1', [claimed.id])).rows[0];
      expect(saved.payload).toEqual(claimed.payload); expect(saved.published_at).toBeInstanceOf(Date);
    } finally { clearTimeout(timer); if (child.exitCode === null) child.kill(); await child.exited; await stderr; }
  }, 15_000);
});
