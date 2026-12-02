import 'reflect-metadata';
import { fetch } from '../auth/financial-client';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import type { MikroORM } from '@mikro-orm/postgresql';
import { Counter } from '@prometheus-io/client';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { AppModule } from '../../src/app.module';
import { createRecoveryFixture } from './recovery-fixture';
import { createOrm } from '../../src/shared/infrastructure/persistence/orm';
import { metrics, OperationalMetrics } from '../../src/shared/infrastructure/observability/metrics';
import { MetricsExporter } from '../../src/shared/infrastructure/observability/metrics-exporter';
import { WorkerMetricsServer } from '../../src/shared/infrastructure/observability/worker-metrics-server';
import { WalletService } from '../../src/modules/wallets/application/wallet-service';
import { PostgresWalletStore } from '../../src/modules/wallets/infrastructure/postgres-wallet-store';
import { ProcessWager } from '../../src/modules/wagering/application/process-wager';
import { PostgresWagerProcessingStore } from '../../src/modules/wagering/infrastructure/postgres-wager-processing-store';
import { ReferenceRetryWorker } from '../../src/modules/wagering/infrastructure/reference-retry-worker';
import { OutboxPublisher } from '../../src/modules/wagering/infrastructure/outbox-publisher';
import { SqsWagerConsumer } from '../../src/modules/wagering/infrastructure/sqs-wager-consumer';
import { observation, scrapeValue } from '../metrics-helpers';
import { ApplicationError } from '../../src/shared/application/application-error';
import { fileURLToPath } from 'node:url';

describe.skipIf(!process.env.TEST_DATABASE_URL || !process.env.TEST_SQS_ENDPOINT)('Operational metrics with PostgreSQL and LocalStack', () => {
  let fixture: Awaited<ReturnType<typeof createRecoveryFixture>>; let app: INestApplication; let orm: MikroORM; let base: string;
  let wallets: WalletService; let processor: ProcessWager;
  beforeEach(async () => {
    metrics.registry.resetMetrics(); fixture = await createRecoveryFixture(); orm = await createOrm(fixture.url);
    wallets = new WalletService(new PostgresWalletStore(orm)); processor = new ProcessWager(new PostgresWagerProcessingStore(orm), undefined, metrics);
    const previous = process.env.DATABASE_URL;
    try { process.env.DATABASE_URL = fixture.url; app = await NestFactory.create(AppModule, { logger: false }); await app.listen(0, '127.0.0.1'); base = await app.getUrl(); }
    finally { if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous; }
  }, 30_000);
  afterEach(async () => { try { await app?.close(); await orm?.close(true); } finally { await fixture?.dispose(); } });
  const open = (amount = '100') => wallets.create(crypto.randomUUID(), { amount, currency: 'BRL' });
  type TestWallet = Awaited<ReturnType<typeof open>>;
  function input(wallet: TestWallet, kind = 'BET', reference?: string) {
    return { providerId: 'metrics', externalTransactionId: crypto.randomUUID(), walletId: wallet.id, playerId: wallet.playerId,
      roundId: 'r', gameId: 'g', kind, money: { amount: '20', currency: 'BRL' }, ...(reference ? { referenceExternalTransactionId: reference } : {}) };
  }
  const execute = (body: ReturnType<typeof input>) => processor.execute(body, body.externalTransactionId, { correlationId: body.walletId });
  async function scrape() { const response = await fetch(`${base}/metrics`); expect(response.status).toBe(200); expect(response.headers.get('content-type')).toContain('text/plain'); return response.text(); }
  async function send(body: ReturnType<typeof input>, messageId = crypto.randomUUID()) {
    await fixture.sqs.send(new SendMessageCommand({ QueueUrl: fixture.inputUrl, MessageGroupId: body.walletId,
      MessageDeduplicationId: crypto.randomUUID(), MessageBody: JSON.stringify({ messageId, type: 'WagerTransactionRequested',
        occurredAt: new Date().toISOString(), data: { ...body, idempotencyKey: body.externalTransactionId } }) })); return messageId;
  }
  const consumer = () => new SqsWagerConsumer(fixture.sqs, processor, { inputQueueUrl: fixture.inputUrl, dlqUrl: fixture.dlqUrl, visibilitySeconds: 2, waitSeconds: 1 });

  test('API exposes empty gauges and scrapes do not create processing observations', async () => {
    const text = await scrape(); expect(scrapeValue(text, 'outbox_pending')).toBe(0); expect(scrapeValue(text, 'outbox_oldest_age_seconds')).toBe(0);
    expect(scrapeValue(text, 'reference_pending')).toBe(0); expect(scrapeValue(text, 'transactions_current', { kind: 'BET', status: 'PROCESSED' })).toBe(0);
    await scrape(); expect(await observation('transaction_outcomes_total')).toBe(0);
    expect(await observation('processing_duration_seconds', {}, '_count')).toBe(0); expect(await observation('reconciliations_total')).toBe(0);
  });
  test('outcomes count committed statuses while replay and rejection remain distinct', async () => {
    const wallet = await open(); const bet = input(wallet); await execute(bet); await execute(bet);
    await execute({ ...input(wallet), money: { amount: '999', currency: 'BRL' } });
    expect(await observation('transaction_outcomes_total', { source: 'opening', kind: 'OPENING', status: 'PROCESSED' })).toBe(1);
    expect(await observation('transaction_outcomes_total', { source: 'http', kind: 'BET', status: 'PROCESSED' })).toBe(1);
    expect(await observation('transaction_outcomes_total', { status: 'REJECTED' })).toBe(1);
    expect(await observation('duplicates_total', { source: 'http', layer: 'transaction' })).toBe(1);
    expect(await observation('processing_duration_seconds', {}, '_count')).toBe(3);
    const text = await scrape(); expect(scrapeValue(text, 'transactions_current', { kind: 'BET', status: 'PROCESSED' })).toBe(1);
    expect(scrapeValue(text, 'outbox_pending')).toBe(5); expect(text).not.toContain(wallet.id); expect(text).not.toContain(wallet.playerId);
  });
  test('transaction and inbox replay are counted once at the correct deduplication layer', async () => {
    const wallet = await open(); const body = input(wallet); const id = await send(body); const worker = consumer();
    expect(await worker.pollOnce()).toBe('acknowledged');
    await send(body, id); expect(await worker.pollOnce()).toBe('acknowledged');
    await send(body); expect(await worker.pollOnce()).toBe('acknowledged');
    expect(await observation('duplicates_total', { source: 'sqs', layer: 'inbox' })).toBe(1);
    expect(await observation('duplicates_total', { source: 'sqs', layer: 'transaction' })).toBe(1);
    expect(await observation('transaction_outcomes_total', { source: 'sqs' })).toBe(1);
    expect(await observation('processing_duration_seconds', { source: 'sqs' }, '_count')).toBe(3);
  });
  test('failed deferred commit does not count an outcome, while recovered SQL retry counts once', async () => {
    const wallet = await open(); metrics.registry.resetMetrics(); const body = input(wallet);
    await fixture.client.query(`CREATE SEQUENCE wagering.metric_retry_count;
      CREATE FUNCTION wagering.metric_commit_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF nextval('wagering.metric_retry_count')<=3 THEN RAISE EXCEPTION 'retryable test failure' USING ERRCODE='40001'; END IF; RETURN NEW; END $$;
      CREATE CONSTRAINT TRIGGER metric_commit_fault AFTER INSERT ON wagering.wallet_ledger_entries DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION wagering.metric_commit_fault()`);
    try {
      await expect(execute(body)).rejects.toHaveProperty('code', 'STORAGE_UNAVAILABLE');
      expect(await observation('transaction_outcomes_total')).toBe(0); expect(await observation('retries_total', { stage: 'sql' })).toBe(2);
      expect(await observation('lock_conflicts_total', { reason: 'serialization_failure' })).toBe(3);
      expect(await observation('processing_duration_seconds', { outcome: 'error' }, '_count')).toBe(1);
      expect((await execute(body)).status).toBe('PROCESSED'); expect(await observation('transaction_outcomes_total')).toBe(1);
    } finally { await fixture.client.query('DROP TRIGGER metric_commit_fault ON wagering.wallet_ledger_entries; DROP FUNCTION wagering.metric_commit_fault(); DROP SEQUENCE wagering.metric_retry_count'); }
  });
  test('reference checks count durable retry schedules and only terminal transitions as new outcomes', async () => {
    const wallet = await open(); const bet = input(wallet); const pending = await execute(input(wallet, 'REFUND', bet.externalTransactionId));
    await fixture.client.query("UPDATE wagering.wager_transactions SET next_attempt_at=clock_timestamp()+interval '1 hour' WHERE id=$1", [pending.transactionId]);
    let text = await scrape(); expect(scrapeValue(text, 'reference_pending')).toBe(1); expect(scrapeValue(text, 'reference_due')).toBe(0);
    const worker = new ReferenceRetryWorker(orm, processor);
    await fixture.client.query('UPDATE wagering.wager_transactions SET next_attempt_at=NULL WHERE id=$1', [pending.transactionId]);
    text = await scrape(); expect(scrapeValue(text, 'reference_due')).toBe(1); await worker.pollOnce();
    expect(await observation('retries_total', { stage: 'reference' })).toBe(1);
    expect(await observation('transaction_outcomes_total', { kind: 'REFUND', status: 'PENDING_REFERENCE' })).toBe(1);
    await execute(bet); await fixture.client.query('UPDATE wagering.wager_transactions SET next_attempt_at=NULL WHERE id=$1', [pending.transactionId]);
    await worker.pollOnce();
    expect(await observation('transaction_outcomes_total', { source: 'reference', kind: 'REFUND', status: 'PROCESSED' })).toBe(1);
    expect(await observation('processing_duration_seconds', { source: 'reference' }, '_count')).toBe(2);
    text = await scrape(); expect(scrapeValue(text, 'reference_pending')).toBe(0); expect(scrapeValue(text, 'reference_due')).toBe(0);
  });
  test('outbox backlog includes active leases and delayed retries, with age from database time', async () => {
    await open(); await fixture.client.query(`UPDATE wagering.outbox_messages SET occurred_at=clock_timestamp()-interval '60 seconds',
      next_attempt_at=clock_timestamp()+interval '1 hour',lease_token=$1,leased_until=clock_timestamp()+interval '1 hour'`, [crypto.randomUUID()]);
    const text = await scrape(); expect(scrapeValue(text, 'outbox_pending')).toBe(2);
    expect(scrapeValue(text, 'outbox_oldest_age_seconds')).toBeGreaterThanOrEqual(60);
    expect(await new OutboxPublisher(orm, fixture.sqs, fixture.eventsUrl).pollOnce()).toBe('idle');
  });
  test('confirmed broker send with failed SQL completion has no publication delay observation', async () => {
    await open(); await fixture.client.query(`CREATE FUNCTION wagering.metric_publish_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.published_at IS NOT NULL THEN RAISE EXCEPTION 'test completion failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER metric_publish_fault BEFORE UPDATE ON wagering.outbox_messages FOR EACH ROW EXECUTE FUNCTION wagering.metric_publish_fault()`);
    const publisher = new OutboxPublisher(orm, fixture.sqs, fixture.eventsUrl);
    try {
      expect(await publisher.pollOnce()).toBe('retry'); expect(await observation('outbox_send_attempts_total', { outcome: 'confirmed' })).toBe(1);
      expect(await observation('outbox_send_attempts_total', { outcome: 'error' })).toBe(0);
      expect(await observation('outbox_publish_delay_seconds', {}, '_count')).toBe(0); expect(await observation('retries_total', { stage: 'outbox' })).toBe(1);
    } finally { await fixture.client.query('DROP TRIGGER metric_publish_fault ON wagering.outbox_messages; DROP FUNCTION wagering.metric_publish_fault()'); }
    await fixture.client.query('UPDATE wagering.outbox_messages SET next_attempt_at=NULL');
    expect(await publisher.pollOnce()).toBe('published'); expect(await publisher.pollOnce()).toBe('published');
    expect(await observation('outbox_publish_delay_seconds', {}, '_count')).toBe(2);
    const text = await scrape(); expect(scrapeValue(text, 'outbox_pending')).toBe(0); expect(scrapeValue(text, 'outbox_oldest_age_seconds')).toBe(0);
  });
  test('broker send failure increments attempts and durable outbox retry without publication', async () => {
    await open(); const sqs = new SQSClient({ endpoint: fixture.endpoint, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    sqs.middlewareStack.add(() => async () => { throw new Error('offline'); }, { step: 'initialize', name: 'offline' });
    try { expect(await new OutboxPublisher(orm, sqs, fixture.eventsUrl).pollOnce()).toBe('retry'); } finally { sqs.destroy(); }
    expect(await observation('outbox_send_attempts_total', { outcome: 'error' })).toBe(1);
    expect(await observation('outbox_publish_delay_seconds', {}, '_count')).toBe(0); expect(await observation('retries_total', { stage: 'outbox' })).toBe(1);
  });
  test('SQS counts confirmed visibility retries and DLQ sends separately from financial outcomes', async () => {
    const wallet = await open(); await send(input(wallet)); metrics.registry.resetMetrics();
    const failing = new SqsWagerConsumer(fixture.sqs, { execute: async () => { throw new ApplicationError('STORAGE_UNAVAILABLE', 'offline'); } },
      { inputQueueUrl: fixture.inputUrl, dlqUrl: fixture.dlqUrl, visibilitySeconds: 2, waitSeconds: 1 });
    expect(await failing.pollOnce()).toBe('retry'); expect(await observation('retries_total', { stage: 'sqs' })).toBe(1);
    expect(await observation('transaction_outcomes_total')).toBe(0); expect(await observation('dlq_sends_total')).toBe(0);
    // A separate FIFO group is immediately available despite the first message's retry visibility.
    const id = crypto.randomUUID(); await fixture.sqs.send(new SendMessageCommand({ QueueUrl: fixture.inputUrl, MessageGroupId: id,
      MessageDeduplicationId: id, MessageBody: 'invalid-json' }));
    expect(await consumer().pollOnce()).toBe('dlq'); expect(await observation('dlq_sends_total', { reason: 'INVALID_INPUT' })).toBe(1);
  });
  test('uncertain DLQ send does not count a confirmation', async () => {
    const id = crypto.randomUUID(); await fixture.sqs.send(new SendMessageCommand({ QueueUrl: fixture.inputUrl, MessageGroupId: id,
      MessageDeduplicationId: id, MessageBody: 'invalid-json' }));
    const sqs = new SQSClient({ endpoint: fixture.endpoint, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, maxAttempts: 1 });
    sqs.middlewareStack.add(next => async args => {
      const result = await next(args);
      if ((args.input as { QueueUrl?: string }).QueueUrl === fixture.dlqUrl) throw new Error('lost confirmation after broker send');
      return result;
    }, { step: 'initialize', name: 'loseDlqConfirmation' });
    try {
      const worker = new SqsWagerConsumer(sqs, processor, { inputQueueUrl: fixture.inputUrl, dlqUrl: fixture.dlqUrl, visibilitySeconds: 2, waitSeconds: 1 });
      await expect(worker.pollOnce()).rejects.toThrow(); expect(await observation('dlq_sends_total')).toBe(0);
    } finally { sqs.destroy(); }
  });
  test('superseded publisher counts broker confirmation but cannot count publication completion', async () => {
    await open();
    const id = (await fixture.client.query('SELECT id FROM wagering.outbox_messages ORDER BY occurred_at,id LIMIT 1')).rows[0].id;
    await fixture.client.query('UPDATE wagering.outbox_messages SET published_at=clock_timestamp() WHERE id<>$1', [id]);
    let reached!: () => void; const sent = new Promise<void>(resolve => { reached = resolve; });
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const sqs = new SQSClient({ endpoint: fixture.endpoint, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, maxAttempts: 1 });
    sqs.middlewareStack.add(next => async args => { const result = await next(args); reached(); await gate; return result; }, { step: 'initialize', name: 'holdPublication' });
    const stale = new OutboxPublisher(orm, sqs, fixture.eventsUrl).pollOnce(); let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([sent, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Publisher checkpoint timeout')), 3000); })]);
      await fixture.client.query("UPDATE wagering.outbox_messages SET leased_until=clock_timestamp()-interval '1 second' WHERE id=$1", [id]);
      expect(await new OutboxPublisher(orm, fixture.sqs, fixture.eventsUrl).pollOnce()).toBe('published');
      release(); expect(await stale).toBe('superseded');
      expect(await observation('outbox_send_attempts_total', { outcome: 'confirmed' })).toBe(2);
      expect(await observation('outbox_publish_delay_seconds', {}, '_count')).toBe(1);
      expect(await observation('retries_total', { stage: 'outbox' })).toBe(0);
    } finally { clearTimeout(timer); release(); await stale; sqs.destroy(); }
  });
  test('reconciliation counts completed checks and errors, without counting invalid input or scrapes', async () => {
    const wallet = await open(); const check = (id: string) => fetch(`${base}/wallets/${id}/reconciliation`, { method: 'POST' });
    expect((await check('invalid')).status).toBe(400); expect((await check(crypto.randomUUID())).status).toBe(404);
    expect((await check(wallet.id)).status).toBe(200);
    await fixture.client.query('BEGIN');
    try {
      await fixture.client.query('ALTER TABLE wagering.wallets DISABLE TRIGGER wallet_ledger_consistent');
      await fixture.client.query('UPDATE wagering.wallets SET balance=90,version=version+1 WHERE id=$1', [wallet.id]);
      await fixture.client.query('ALTER TABLE wagering.wallets ENABLE TRIGGER wallet_ledger_consistent'); await fixture.client.query('COMMIT');
    } catch (error) { await fixture.client.query('ROLLBACK'); throw error; }
    await check(wallet.id); await check(wallet.id); await scrape();
    expect(await observation('reconciliations_total', { result: 'consistent' })).toBe(1);
    expect(await observation('reconciliations_total', { result: 'discrepancy' })).toBe(2);
    expect(await observation('reconciliations_total', { result: 'error' })).toBe(1); expect(await observation('reconciliation_discrepancies_total')).toBe(2);
  });
  test('concurrent scrape-local gauges stay consistent during committed financial writes', async () => {
    const wallet = await open();
    const writing = (async () => { for (let i = 0; i < 15; i++) await execute(input(wallet, 'WIN')); })();
    const texts = await Promise.all(Array.from({ length: 15 }, () => scrape())); await writing;
    for (const text of texts) {
      const wins = scrapeValue(text, 'transactions_current', { kind: 'WIN', status: 'PROCESSED' });
      expect(scrapeValue(text, 'outbox_pending')).toBe(2 + wins * 2);
    }
  });
  test('worker exporter closes its listener and fresh registries recover gauges without old observations', async () => {
    const wallet = await open(); await execute(input(wallet));
    const restarted = new OperationalMetrics(); const exporter = new MetricsExporter(fixture.url, restarted); const worker = new WorkerMetricsServer(exporter);
    const port = await worker.listen(0, '127.0.0.1'); const url = `http://127.0.0.1:${port}/metrics`;
    try {
      const text = await (await fetch(url)).text(); expect(scrapeValue(text, 'outbox_pending')).toBe(4);
      expect(scrapeValue(text, 'transactions_current', { kind: 'BET', status: 'PROCESSED' })).toBe(1);
      expect(await observation('transaction_outcomes_total', {}, '', restarted)).toBe(0);
      expect((await fetch(`http://127.0.0.1:${port}/other`)).status).toBe(404);
    } finally { await worker.close(); await worker.close(); }
    await expect(fetch(url)).rejects.toThrow();
  });
  test('two actual worker processes expose independent counters and restart recovers durable gauges', async () => {
    const wallet = await open(); const children: Bun.Subprocess<'ignore', 'ignore', 'pipe'>[] = []; const outputs: Promise<string>[] = [];
    async function start() {
      let ready!: (port: number) => void; const started = new Promise<number>(resolve => { ready = resolve; });
      const child = Bun.spawn([process.execPath, fileURLToPath(new URL('./fixtures/metrics-worker-child.ts', import.meta.url))], {
        env: { ...process.env, DATABASE_URL: fixture.url, SQS_ENDPOINT: fixture.endpoint, WORKER_METRICS_PORT: '0',
          SQS_INPUT_QUEUE_NAME: fixture.inputUrl.split('/').at(-1)!, SQS_DLQ_NAME: fixture.dlqUrl.split('/').at(-1)!,
          SQS_EVENTS_QUEUE_NAME: fixture.eventsUrl.split('/').at(-1)!, AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test' },
        stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', ipc: (reply: { port: number }) => ready(reply.port),
      });
      children.push(child); outputs.push(new Response(child.stderr).text()); let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const port = await Promise.race([started, child.exited.then(code => { throw new Error(`Worker exited before metrics startup: ${code}`); }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Worker metrics startup timeout')), 8000); })]);
        return { child, url: `http://127.0.0.1:${port}/metrics` };
      } finally { clearTimeout(timer); }
    }
    try {
      const [a, b] = await Promise.all([start(), start()]); await send(input(wallet));
      let samples: string[] = []; let observed = false;
      for (let i = 0; i < 100; i++) {
        samples = await Promise.all([a.url, b.url].map(async url => (await fetch(url)).text()));
        if (samples.reduce((sum, text) => sum + scrapeValue(text, 'transaction_outcomes_total', { source: 'sqs', kind: 'BET', status: 'PROCESSED' }), 0) === 1) { observed = true; break; }
        await Bun.sleep(20);
      }
      expect(observed).toBe(true);
      const winner = scrapeValue(samples[0]!, 'transaction_outcomes_total', { source: 'sqs' }) === 1 ? a : b;
      const other = winner === a ? b : a;
      expect(scrapeValue(await (await fetch(other.url)).text(), 'transaction_outcomes_total', { source: 'sqs' })).toBe(0);
      winner.child.kill(); await winner.child.exited;
      const restarted = await start(); const text = await (await fetch(restarted.url)).text();
      expect(scrapeValue(text, 'transaction_outcomes_total', { source: 'sqs' })).toBe(0);
      expect(scrapeValue(text, 'transactions_current', { kind: 'BET', status: 'PROCESSED' })).toBe(1);
      expect((await fixture.client.query('SELECT balance FROM wagering.wallets WHERE id=$1', [wallet.id])).rows[0].balance).toBe('80.00');
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill();
      await Promise.all(children.map(child => child.exited)); await Promise.all(outputs);
    }
  }, 20_000);
  test('database-unavailable scrape returns sanitized 503 rather than stale gauges, while financial processing survives failed metric writes', async () => {
    const wallet = await open();
    const counter = metrics.registry.getSingleMetric('wagering_transaction_outcomes_total') as Counter<string>;
    const failure = spyOn(counter, 'inc').mockImplementation(() => { throw new Error('metrics failure'); });
    try { expect((await execute(input(wallet))).balance.amount).toBe('80.00'); } finally { failure.mockRestore(); }
    await scrape();
    await fixture.client.query('ALTER TABLE wagering.outbox_messages RENAME TO metric_unavailable_outbox');
    try {
      const response = await fetch(`${base}/metrics`); expect(response.status).toBe(503); const text = await response.text();
      expect(text).not.toContain('wagering_outbox_pending'); expect(text).not.toContain('SELECT'); expect(JSON.parse(text)).toHaveProperty('code', 'STORAGE_UNAVAILABLE');
    } finally { await fixture.client.query('ALTER TABLE wagering.metric_unavailable_outbox RENAME TO outbox_messages'); }
  });
  test('locked gauge query has a two-second statement deadline and worker export returns 503', async () => {
    const server = new WorkerMetricsServer(new MetricsExporter(fixture.url)); const port = await server.listen(0, '127.0.0.1');
    await fixture.client.query('BEGIN');
    try {
      await fixture.client.query('LOCK TABLE wagering.outbox_messages IN ACCESS EXCLUSIVE MODE');
      const response = await fetch(`http://127.0.0.1:${port}/metrics`); expect(response.status).toBe(503);
      expect(await response.json()).toHaveProperty('code', 'STORAGE_UNAVAILABLE');
    } finally { await fixture.client.query('ROLLBACK'); await server.close(); }
  }, 8000);
});
