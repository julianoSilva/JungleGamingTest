import 'reflect-metadata';
import { fetch, fixtureAuthorization } from '../auth/financial-client';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import type { MikroORM } from '@mikro-orm/postgresql';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { createRecoveryFixture } from './recovery-fixture';
import { createOrm } from '../../src/shared/infrastructure/persistence/orm';
import { AppModule } from '../../src/app.module';
import { WalletService } from '../../src/modules/wallets/application/wallet-service';
import { PostgresWalletStore } from '../../src/modules/wallets/infrastructure/postgres-wallet-store';
import { ProcessWager } from '../../src/modules/wagering/application/process-wager';
import { PostgresWagerProcessingStore } from '../../src/modules/wagering/infrastructure/postgres-wager-processing-store';
import { SqsWagerConsumer } from '../../src/modules/wagering/infrastructure/sqs-wager-consumer';
import { ReferenceRetryWorker } from '../../src/modules/wagering/infrastructure/reference-retry-worker';
import { OutboxPublisher } from '../../src/modules/wagering/infrastructure/outbox-publisher';

describe.skipIf(!process.env.TEST_DATABASE_URL || !process.env.TEST_SQS_ENDPOINT)('Structured lifecycle logs with real services', () => {
  let fixture: Awaited<ReturnType<typeof createRecoveryFixture>>; let orm: MikroORM; let app: INestApplication; let base: string;
  let records: Record<string, unknown>[]; let capture: ReturnType<typeof spyOn<typeof console, 'log'>>;
  let wallets: WalletService; let processor: ProcessWager;
  beforeEach(async () => {
    fixture = await createRecoveryFixture(); orm = await createOrm(fixture.url);
    wallets = new WalletService(new PostgresWalletStore(orm)); processor = new ProcessWager(new PostgresWagerProcessingStore(orm));
    const previous = process.env.DATABASE_URL;
    try { process.env.DATABASE_URL = fixture.url; app = await NestFactory.create(AppModule, { logger: false }); await app.listen(0, '127.0.0.1'); base = await app.getUrl(); }
    finally { if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous; }
  }, 30_000);
  beforeEach(() => { records = []; capture = spyOn(console, 'log').mockImplementation(line => { records.push(JSON.parse(String(line))); }); });
  afterEach(() => { capture.mockRestore(); });
  afterEach(async () => { try { await app?.close(); await orm?.close(true); } finally { await fixture?.dispose(); } });
  const open = () => wallets.create(crypto.randomUUID(), { amount: '100', currency: 'BRL' });
  type TestWallet = Awaited<ReturnType<typeof open>>;
  function input(wallet: TestWallet, kind = 'BET', reference?: string) {
    return { providerId: 'logging', externalTransactionId: crypto.randomUUID(), playerId: wallet.playerId, walletId: wallet.id,
      roundId: 'r', gameId: 'g', kind, money: { amount: '20', currency: 'BRL' }, ...(reference ? { referenceExternalTransactionId: reference } : {}) };
  }
  async function submit(body: ReturnType<typeof input>, correlationId: string, key = `private-key-${body.externalTransactionId}`) {
    return fetch(`${base}/wagering/transactions`, { method: 'POST', headers: { 'Content-Type': 'application/json',
      'X-Correlation-Id': correlationId, 'Idempotency-Key': key, Authorization: await fixtureAuthorization({ providerId: 'logging' }) }, body: JSON.stringify(body) });
  }
  const logs = (event: string, transactionId?: string) => records.filter(record => record.event === event && (!transactionId || record.transactionId === transactionId));
  test('concurrent HTTP scopes preserve correlation and replay is distinct from a committed financial outcome', async () => {
    const wallet = await open(); records = [];
    const requests = Array.from({ length: 12 }, () => input(wallet, 'WIN'));
    const results = await Promise.all(requests.map(async (body, index) => {
      const response = await submit(body, `http-${index}`); expect(response.status).toBe(200); expect(response.headers.get('x-correlation-id')).toBe(`http-${index}`);
      return await response.json() as { transactionId: string };
    }));
    for (let index = 0; index < results.length; index++) expect(logs('wager_committed', results[index]!.transactionId)).toEqual([
      expect.objectContaining({ service: 'api', source: 'http', correlationId: `http-${index}`, messageId: null, walletId: wallet.id, providerId: 'logging' }),
    ]);
    await submit(requests[0]!, 'replay-context'); expect(logs('wager_replayed', results[0]!.transactionId)).toHaveLength(1);
    expect(logs('wager_committed')).toHaveLength(12);
    const serialized = JSON.stringify(records); expect(serialized).not.toContain('private-key'); expect(serialized).not.toContain((await fixtureAuthorization({ providerId: 'logging' })).slice('Bearer '.length));
    expect(serialized).not.toContain(wallet.playerId); expect(serialized).not.toContain('balance'); expect(serialized).not.toContain('payload');
  });
  test('deferred commit failure never logs committed success and exposes only safe failure codes', async () => {
    const wallet = await open(); const body = input(wallet); records = [];
    await fixture.client.query(`CREATE FUNCTION wagering.log_commit_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      RAISE EXCEPTION 'private SQL and financial payload'; END $$;
      CREATE CONSTRAINT TRIGGER log_commit_fault AFTER INSERT ON wagering.wallet_ledger_entries DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION wagering.log_commit_fault()`);
    try { expect((await submit(body, 'rolled-back')).status).toBe(500); }
    finally { await fixture.client.query('DROP TRIGGER log_commit_fault ON wagering.wallet_ledger_entries; DROP FUNCTION wagering.log_commit_fault()'); }
    expect(logs('wager_committed')).toEqual([]); expect(logs('processing_failed').length).toBeGreaterThan(0);
    expect(JSON.stringify(records)).not.toContain('private SQL');
    expect(logs('processing_failed')).toEqual(expect.arrayContaining([expect.objectContaining({ correlationId: 'rolled-back', code: 'P0001' })]));
    expect((await submit(body, 'after-rollback')).status).toBe(200); expect(logs('wager_committed')).toHaveLength(1);
  });
  test('a paused precommit transaction emits no success until PostgreSQL confirms the commit', async () => {
    const wallet = await open(); const writer = await createOrm(fixture.url); const body = input(wallet); records = [];
    let reached!: () => void; const flushed = new Promise<void>(resolve => { reached = resolve; });
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    writer.em.getEventManager().registerSubscriber({ async beforeTransactionCommit() { reached(); await gate; } });
    const running = new ProcessWager(new PostgresWagerProcessingStore(writer)).execute(body, 'precommit-private', { correlationId: 'precommit' });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([flushed, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Commit checkpoint timed out')), 3000); })]);
      expect(logs('wager_committed')).toEqual([]);
    } finally { clearTimeout(timer); release(); await running; await writer.close(true); }
    expect(logs('wager_committed')).toHaveLength(1);
    expect(logs('wager_committed')[0]).toHaveProperty('correlationId', 'precommit');
  });
  test('opening event correlation survives the HTTP boundary and its later publication', async () => {
    records = [];
    const response = await fetch(`${base}/wallets`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Correlation-Id': 'opening-context' },
      body: JSON.stringify({ playerId: crypto.randomUUID(), initialBalance: { amount: '10', currency: 'BRL' } }) });
    expect(response.status).toBe(201); const wallet = await response.json() as { id: string };
    expect(logs('wager_committed')).toEqual([expect.objectContaining({ source: 'opening', correlationId: 'opening-context', walletId: wallet.id })]);
    const events = (await fixture.client.query('SELECT payload FROM wagering.outbox_messages WHERE aggregate_id=$1', [wallet.id])).rows;
    expect(events).toHaveLength(2); for (const event of events) expect(event.payload.correlationId).toBe('opening-context');
  });
  test('SQL retry logs attempts but only one final committed outcome', async () => {
    const wallet = await open(); records = [];
    await fixture.client.query(`CREATE SEQUENCE wagering.log_retry_count;
      CREATE FUNCTION wagering.log_retry_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF nextval('wagering.log_retry_count')=1 THEN RAISE EXCEPTION 'private retry payload' USING ERRCODE='40001'; END IF; RETURN NEW; END $$;
      CREATE CONSTRAINT TRIGGER log_retry_fault AFTER INSERT ON wagering.wallet_ledger_entries DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION wagering.log_retry_fault()`);
    try { expect((await submit(input(wallet), 'retry-context')).status).toBe(200); }
    finally { await fixture.client.query('DROP TRIGGER log_retry_fault ON wagering.wallet_ledger_entries; DROP FUNCTION wagering.log_retry_fault(); DROP SEQUENCE wagering.log_retry_count'); }
    expect(logs('wager_committed')).toHaveLength(1);
    expect(logs('retry_scheduled')).toEqual([expect.objectContaining({ stage: 'sql', correlationId: 'retry-context', code: '40001', attempt: 2 })]);
    expect(JSON.stringify(records)).not.toContain('private retry payload');
  });
  test('uncertain ACK is separate from the committed financial result', async () => {
    const wallet = await open(); const body = input(wallet); records = [];
    const sqs = new SQSClient({ endpoint: fixture.endpoint, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, maxAttempts: 1 });
    sqs.middlewareStack.add(next => async args => {
      if ((args.input as { ReceiptHandle?: string }).ReceiptHandle && !('VisibilityTimeout' in args.input)) throw new Error('private-ack-failure');
      return next(args);
    }, { step: 'initialize', name: 'failAck' });
    const messageId = crypto.randomUUID();
    await fixture.sqs.send(new SendMessageCommand({ QueueUrl: fixture.inputUrl, MessageGroupId: wallet.id, MessageDeduplicationId: messageId,
      MessageBody: JSON.stringify({ messageId, type: 'WagerTransactionRequested', occurredAt: new Date().toISOString(), correlationId: 'ack-context', data: { ...body, idempotencyKey: body.externalTransactionId } }) }));
    try {
      const consumer = new SqsWagerConsumer(sqs, processor, { inputQueueUrl: fixture.inputUrl, dlqUrl: fixture.dlqUrl, waitSeconds: 1, visibilitySeconds: 2 });
      expect(await consumer.pollOnce()).toBe('retry');
      expect(logs('wager_committed')).toHaveLength(1); expect(logs('sqs_acknowledged')).toEqual([]);
      expect(logs('sqs_ack_failed')).toEqual([expect.objectContaining({ messageId, correlationId: 'ack-context', code: 'UNKNOWN_ERROR' })]);
      expect(logs('dlq_send_confirmed')).toEqual([]);
    } finally { sqs.destroy(); }
    // Consume the original delivery after its retry visibility; keep the shared test queue empty.
    const replacement = new SqsWagerConsumer(fixture.sqs, processor, { inputQueueUrl: fixture.inputUrl, dlqUrl: fixture.dlqUrl, waitSeconds: 1, visibilitySeconds: 2 });
    for (let i = 0; i < 3; i++) { if (await replacement.pollOnce() === 'acknowledged') break; }
    expect(logs('wager_committed')).toHaveLength(1); expect(logs('wager_replayed')).toHaveLength(1);
  });
  test('malformed queue payload is dead-lettered without logging its body or inventing application IDs', async () => {
    records = []; const id = crypto.randomUUID();
    await fixture.sqs.send(new SendMessageCommand({ QueueUrl: fixture.inputUrl, MessageGroupId: id, MessageDeduplicationId: id, MessageBody: 'private-malformed-body' }));
    const consumer = new SqsWagerConsumer(fixture.sqs, processor, { inputQueueUrl: fixture.inputUrl, dlqUrl: fixture.dlqUrl, waitSeconds: 1, visibilitySeconds: 2 });
    expect(await consumer.pollOnce()).toBe('dlq');
    expect(logs('dlq_send_confirmed')).toEqual([expect.objectContaining({ service: 'worker', messageId: null, transactionId: null, walletId: null, providerId: null })]);
    expect(JSON.stringify(records)).not.toContain('private-malformed-body'); expect(logs('wager_committed')).toEqual([]);
  });
  test('SQS, reference continuation and published events retain application correlation without conflating identities', async () => {
    const wallet = await open(); const bet = input(wallet); const refund = input(wallet, 'REFUND', bet.externalTransactionId);
    const consumer = new SqsWagerConsumer(fixture.sqs, processor, { inputQueueUrl: fixture.inputUrl, dlqUrl: fixture.dlqUrl, waitSeconds: 1, visibilitySeconds: 2 });
    const messageId = crypto.randomUUID(); records = [];
    await fixture.sqs.send(new SendMessageCommand({ QueueUrl: fixture.inputUrl, MessageGroupId: wallet.id, MessageDeduplicationId: messageId,
      MessageBody: JSON.stringify({ messageId, type: 'WagerTransactionRequested', occurredAt: new Date().toISOString(), correlationId: 'durable-correlation',
        data: { ...refund, idempotencyKey: refund.externalTransactionId } }) }));
    expect(await consumer.pollOnce()).toBe('acknowledged');
    const pending = logs('wager_committed').find(record => record.status === 'PENDING_REFERENCE')!;
    expect(pending).toMatchObject({ service: 'worker', source: 'sqs', correlationId: 'durable-correlation', messageId, providerId: 'logging', walletId: wallet.id });
    expect(logs('sqs_acknowledged', pending.transactionId as string)).toHaveLength(1);
    await processor.execute(bet, bet.externalTransactionId, { correlationId: 'reference-arrival' });
    await fixture.client.query('UPDATE wagering.wager_transactions SET next_attempt_at=clock_timestamp() WHERE id=$1', [pending.transactionId]);
    expect(await new ReferenceRetryWorker(orm, processor).pollOnce()).toBe(true);
    expect(logs('reference_checked', pending.transactionId as string)).toEqual([expect.objectContaining({ correlationId: 'durable-correlation', messageId: null, source: 'reference', service: 'worker' })]);
    expect(logs('wager_committed', pending.transactionId as string)).toHaveLength(2);
    // Each case owns its database/queues, so correlation checks drain only this case's events.
    const publisher = new OutboxPublisher(orm, fixture.sqs, fixture.eventsUrl);
    for (let i = 0; i < 100 && await publisher.pollOnce() !== 'idle'; i++) {}
    const publications = logs('outbox_published', pending.transactionId as string);
    expect(publications).toHaveLength(3);
    for (const record of publications) expect(record).toMatchObject({ service: 'worker', correlationId: 'durable-correlation', messageId: null });
    expect(new Set(publications.map(record => record.eventId)).size).toBe(3);
  });
  test('reconciliation discrepancy emits one warning without balances or diagnostic amounts', async () => {
    const wallet = await open(); records = [];
    await fixture.client.query('BEGIN');
    try {
      await fixture.client.query('ALTER TABLE wagering.wallets DISABLE TRIGGER wallet_ledger_consistent');
      await fixture.client.query('UPDATE wagering.wallets SET balance=90,version=version+1 WHERE id=$1', [wallet.id]);
      await fixture.client.query('ALTER TABLE wagering.wallets ENABLE TRIGGER wallet_ledger_consistent'); await fixture.client.query('COMMIT');
    } catch (error) { await fixture.client.query('ROLLBACK'); throw error; }
    const response = await fetch(`${base}/wallets/${wallet.id}/reconciliation`, { method: 'POST', headers: { 'X-Correlation-Id': 'audit-correlation' } });
    expect(response.status).toBe(200); expect(await response.json()).toHaveProperty('consistent', false);
    expect(logs('reconciliation_discrepancy')).toEqual([expect.objectContaining({ level: 'warn', correlationId: 'audit-correlation', walletId: wallet.id, consistent: false, checkedEntries: 1 })]);
    expect(logs('reconciliation_completed')).toEqual([]); expect(JSON.stringify(records)).not.toContain('90.00'); expect(JSON.stringify(records)).not.toContain('difference');
  });
  test('failed primary and fallback logging cannot change committed HTTP or SQS outcomes', async () => {
    const wallet = await open(); const body = input(wallet);
    capture.mockImplementation(() => { throw new Error('sink unavailable'); });
    const fallback = spyOn(console, 'error').mockImplementation(() => { throw new Error('fallback unavailable'); });
    try {
      expect((await submit(body, 'sink-outage')).status).toBe(200);
      const consumer = new SqsWagerConsumer(fixture.sqs, processor, { inputQueueUrl: fixture.inputUrl, dlqUrl: fixture.dlqUrl, waitSeconds: 1, visibilitySeconds: 2 });
      const messageId = crypto.randomUUID();
      await fixture.sqs.send(new SendMessageCommand({ QueueUrl: fixture.inputUrl, MessageGroupId: wallet.id, MessageDeduplicationId: messageId,
        MessageBody: JSON.stringify({ messageId, type: 'WagerTransactionRequested', occurredAt: new Date().toISOString(), data: { ...body, idempotencyKey: `private-key-${body.externalTransactionId}` } }) }));
      expect(await consumer.pollOnce()).toBe('acknowledged');
      expect((await fixture.client.query('SELECT balance FROM wagering.wallets WHERE id=$1', [wallet.id])).rows[0].balance).toBe('80.00');
      expect((await fixture.client.query('SELECT count(*) FROM wagering.wallet_ledger_entries WHERE wallet_id=$1', [wallet.id])).rows[0].count).toBe('2');
    } finally { fallback.mockRestore(); }
  });
});
