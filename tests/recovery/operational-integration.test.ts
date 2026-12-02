import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { fetch } from '../auth/financial-client';
import { GetQueueUrlCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import { createSqsClient } from '../../src/shared/infrastructure/messaging/sqs-client';
import { loadEnvironment } from '../../src/config/environment';
import { createOperationalFixture, type OperationalChild } from './operational-fixture';
import { scrapeValue } from '../metrics-helpers';

describe.skipIf(!process.env.TEST_DATABASE_URL || !process.env.TEST_SQS_ENDPOINT)('Combined operational integration acceptance', () => {
  let fixture: Awaited<ReturnType<typeof createOperationalFixture>>;
  let api: { child: OperationalChild; base: string };
  let dispose: (() => Promise<void>) | undefined;
  beforeEach(async () => { dispose = undefined; fixture = await createOperationalFixture(); dispose = fixture.dispose; api = await fixture.start(); }, 15_000);
  afterEach(async () => { await dispose?.(); }, 15_000);
  async function eventually(check: () => Promise<boolean>, timeout = 5000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { if (await check()) return; await Bun.sleep(20); }
    throw new Error('Operational checkpoint timeout');
  }
  async function open() {
    const response = await fetch(`${api.base}/wallets`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerId: crypto.randomUUID(), initialBalance: { amount: '100', currency: 'BRL' } }) });
    expect(response.status).toBe(201); return response.json() as Promise<{ id: string; playerId: string }>;
  }
  function input(wallet: Awaited<ReturnType<typeof open>>, amount = '20') {
    return { providerId: 'operations', externalTransactionId: crypto.randomUUID(), walletId: wallet.id, playerId: wallet.playerId,
      roundId: 'r', gameId: 'g', kind: 'BET', money: { amount, currency: 'BRL' } };
  }
  const submit = (body: ReturnType<typeof input>, correlation: string) => fetch(`${api.base}/wagering/transactions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': body.externalTransactionId, 'X-Correlation-Id': correlation }, body: JSON.stringify(body) });
  const audit = (id: string) => fetch(`${api.base}/wallets/${id}/reconciliation`, { method: 'POST', headers: { 'X-Correlation-Id': 'operational-audit' } });
  const readiness = () => fetch(`${api.base}/health/ready`, { signal: AbortSignal.timeout(6000) });
  async function metrics(base = api.base) { const response = await fetch(`${base}/metrics`, { signal: AbortSignal.timeout(6000) }); expect(response.status).toBe(200); return response.text(); }

  test('contention and duplicate traffic agree across reconciliation, logs, metrics and readiness', async () => {
    const wallet = await open(); const a = input(wallet, '80'); const b = input(wallet, '80');
    await fixture.client.query('BEGIN'); await fixture.client.query('SELECT id FROM wagering.wallets WHERE id=$1 FOR UPDATE', [wallet.id]);
    const responses = Promise.all([submit(a, 'contended-original'), submit(b, 'competing-bet'),
      ...Array.from({ length: 5 }, (_, index) => submit(a, `duplicate-${index}`))]);
    try {
      const check = await audit(wallet.id); expect(check.status).toBe(200);
      expect(await check.json()).toMatchObject({ consistent: true, checkedEntries: 1, storedBalance: { amount: '100.00' } });
      expect((await readiness()).status).toBe(200);
      await eventually(async () => scrapeValue(await metrics(), 'lock_conflicts_total', { reason: 'lock_timeout' }) > 0, 4500);
      expect(api.child.records.filter(record => record.event === 'wager_committed' && record.kind === 'BET')).toEqual([]);
    } finally { await fixture.client.query('ROLLBACK'); }
    const completed = await responses; expect(completed[0]!.status).toBe(completed[2]!.status);
    expect([completed[0]!.status, completed[1]!.status].sort()).toEqual([200, 422]);
    const check = await audit(wallet.id); expect(await check.json()).toMatchObject({ consistent: true, checkedEntries: 2, storedBalance: { amount: '20.00' } });
    const text = await metrics();
    expect(scrapeValue(text, 'transaction_outcomes_total', { kind: 'BET', status: 'PROCESSED' })).toBe(1);
    expect(scrapeValue(text, 'transaction_outcomes_total', { kind: 'BET', status: 'REJECTED' })).toBe(1);
    expect(scrapeValue(text, 'duplicates_total', { source: 'http' })).toBe(5);
    expect(api.child.records.filter(record => record.event === 'wager_committed' && record.kind === 'BET')).toHaveLength(2);
    expect(api.child.records.filter(record => record.event === 'wager_replayed')).toHaveLength(5);
    expect(api.child.records.some(record => record.event === 'retry_scheduled' && record.code === '55P03')).toBe(true);
  }, 15_000);

  test('broker outage leaves finances consistent and backlog observable until worker recovery', async () => {
    const wallet = await open(); const worker = await fixture.start('worker');
    await eventually(async () => scrapeValue(await metrics(), 'outbox_pending') === 0);
    fixture.broker('down'); const body = input(wallet);
    const response = await submit(body, 'broker-outage-operation'); expect(response.status).toBe(200);
    const result = await response.json() as { transactionId: string };
    const ready = await readiness(); expect(ready.status).toBe(503); expect(await ready.json()).toEqual({ status: 'not_ready', checks: { postgres: true, sqs: false } });
    expect((await fetch(`${api.base}/health/live`)).status).toBe(200);
    expect(await (await audit(wallet.id)).json()).toMatchObject({ consistent: true, storedBalance: { amount: '80.00' } });
    await eventually(async () => scrapeValue(await metrics(worker.base), 'retries_total', { stage: 'outbox' }) >= 1);
    expect(scrapeValue(await metrics(), 'outbox_pending')).toBe(2);
    expect(worker.child.records.some(record => record.event === 'outbox_publish_failed' && record.correlationId === 'broker-outage-operation')).toBe(true);
    fixture.broker('up');
    await eventually(async () => scrapeValue(await metrics(), 'outbox_pending') === 0);
    expect((await readiness()).status).toBe(200);
    const messageId = crypto.randomUUID(); await fixture.sqs.send(new SendMessageCommand({ QueueUrl: fixture.inputUrl, MessageGroupId: wallet.id,
      MessageDeduplicationId: messageId, MessageBody: JSON.stringify({ messageId, type: 'WagerTransactionRequested', occurredAt: new Date().toISOString(),
        correlationId: 'queue-redelivery', data: { ...body, idempotencyKey: body.externalTransactionId } }) }));
    await eventually(async () => worker.child.records.some(record => record.event === 'sqs_acknowledged' && record.transactionId === result.transactionId && record.idempotentReplay === true));
    expect(scrapeValue(await metrics(worker.base), 'duplicates_total', { source: 'sqs', layer: 'transaction' })).toBe(1);
    expect(await (await audit(wallet.id)).json()).toMatchObject({ consistent: true, checkedEntries: 2, storedBalance: { amount: '80.00' } });
  }, 20_000);

  test('dropping idle database connections keeps the API alive and permits dependency recovery', async () => {
    expect((await readiness()).status).toBe(200); await metrics();
    fixture.database(false); await Bun.sleep(100);
    // An idle pg Pool error must not terminate the process before health can report it.
    expect(api.child.process.exitCode).toBeNull();
    const before = { ...fixture.counts };
    const live = await fetch(`${api.base}/health/live`); expect(live.status).toBe(200); expect(await live.json()).toEqual({ status: 'alive' });
    expect(fixture.counts).toEqual(before);
    const ready = await readiness(); expect(ready.status).toBe(503); expect(await ready.json()).toEqual({ status: 'not_ready', checks: { postgres: false, sqs: true } });
    const failedMetrics = await fetch(`${api.base}/metrics`); expect(failedMetrics.status).toBe(503);
    expect(await failedMetrics.json()).toHaveProperty('code', 'STORAGE_UNAVAILABLE');
    fixture.database(true); await eventually(async () => (await readiness()).status === 200);
    const wallet = await open(); expect(await (await audit(wallet.id)).json()).toHaveProperty('consistent', true);
    expect(api.child.invalidLogLines).toBe(0);
  }, 15_000);

  test('worker and metrics listener survive database loss and resume queued financial work after recovery', async () => {
    const wallet = await open(); const worker = await fixture.start('worker');
    await eventually(async () => scrapeValue(await metrics(worker.base), 'outbox_pending') === 0);
    fixture.database(false); await Bun.sleep(100);
    expect(worker.child.process.exitCode).toBeNull(); expect(api.child.process.exitCode).toBeNull();
    const unavailable = await fetch(`${worker.base}/metrics`); expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toHaveProperty('code', 'STORAGE_UNAVAILABLE');
    fixture.database(true); const body = input(wallet); const id = crypto.randomUUID();
    await fixture.sqs.send(new SendMessageCommand({ QueueUrl: fixture.inputUrl, MessageGroupId: wallet.id, MessageDeduplicationId: id,
      MessageBody: JSON.stringify({ messageId: id, type: 'WagerTransactionRequested', occurredAt: new Date().toISOString(),
        correlationId: 'database-recovered', data: { ...body, idempotencyKey: body.externalTransactionId } }) }));
    await eventually(async () => worker.child.records.some(record => record.event === 'sqs_acknowledged' && record.messageId === id));
    expect(await (await audit(wallet.id)).json()).toMatchObject({ consistent: true, checkedEntries: 2, storedBalance: { amount: '80.00' } });
    await eventually(async () => scrapeValue(await metrics(worker.base), 'outbox_pending') === 0);
    expect((await readiness()).status).toBe(200);
    expect(worker.child.invalidLogLines).toBe(0); expect(api.child.invalidLogLines).toBe(0);
  }, 15_000);

  test('stalled SQS checks fail readiness within a bounded deadline while liveness performs no dependency I/O', async () => {
    expect((await readiness()).status).toBe(200); fixture.broker('stall');
    try {
      const before = { ...fixture.counts };
      expect((await fetch(`${api.base}/health/live`)).status).toBe(200); expect(fixture.counts).toEqual(before);
      const started = performance.now();
      const response = await fetch(`${api.base}/health/ready`, { signal: AbortSignal.timeout(5500) }).catch(() => null);
      expect(response).not.toBeNull(); expect(response!.status).toBe(503); expect(performance.now() - started).toBeLessThan(4500);
      expect(await response!.json()).toEqual({ status: 'not_ready', checks: { postgres: true, sqs: false } });
    } finally { fixture.broker('up'); }
  }, 10_000);

  test('shared worker SQS client enforces per-request deadlines and recovers after a stalled broker', async () => {
    const client = createSqsClient(loadEnvironment({ DATABASE_URL: fixture.url, SQS_ENDPOINT: fixture.brokerEndpoint, AWS_REGION: 'us-east-1' }));
    client.config.credentials = async () => ({ accessKeyId: 'test', secretAccessKey: 'test' });
    const command = () => new GetQueueUrlCommand({ QueueName: fixture.inputUrl.split('/').at(-1)! });
    let timer: ReturnType<typeof setTimeout> | undefined;
    fixture.broker('stall');
    try {
      const outcome = await Promise.race([
        client.send(command(), { requestTimeout: 100 }).then(() => 'unexpected_success', () => 'request_failed'),
        new Promise<string>(resolve => { timer = setTimeout(() => resolve('watchdog_expired'), 4000); }),
      ]);
      expect(outcome).toBe('request_failed');
      fixture.broker('up'); expect((await client.send(command())).QueueUrl).toBe(fixture.inputUrl);
    } finally { clearTimeout(timer); fixture.broker('up'); client.destroy(); }
  }, 10_000);

  test('discrepancies are visible in audit logs and metrics without making healthy dependencies unready', async () => {
    const wallet = await open(); await fixture.client.query('BEGIN');
    try {
      await fixture.client.query('ALTER TABLE wagering.wallets DISABLE TRIGGER wallet_ledger_consistent');
      await fixture.client.query('UPDATE wagering.wallets SET balance=90,version=version+1 WHERE id=$1', [wallet.id]);
      await fixture.client.query('ALTER TABLE wagering.wallets ENABLE TRIGGER wallet_ledger_consistent'); await fixture.client.query('COMMIT');
    } catch (error) { await fixture.client.query('ROLLBACK'); throw error; }
    const check = await audit(wallet.id); expect(check.status).toBe(200); expect(await check.json()).toMatchObject({ consistent: false, difference: { amount: '-10.00' } });
    expect((await readiness()).status).toBe(200); expect((await fetch(`${api.base}/health/live`)).status).toBe(200);
    expect(scrapeValue(await metrics(), 'reconciliation_discrepancies_total')).toBe(1);
    const warning = api.child.records.filter(record => record.event === 'reconciliation_discrepancy');
    expect(warning).toEqual([expect.objectContaining({ correlationId: 'operational-audit', walletId: wallet.id, level: 'warn' })]);
    expect(JSON.stringify(warning)).not.toContain('-10.00');
    expect((await fixture.client.query('SELECT balance FROM wagering.wallets WHERE id=$1', [wallet.id])).rows[0].balance).toBe('90.00');
  });

  test('a missing events queue makes readiness fail even when input and DLQ exist', async () => {
    const misconfigured = await fixture.start('api', { SQS_EVENTS_QUEUE_NAME: `missing-${crypto.randomUUID()}.fifo` });
    const response = await fetch(`${misconfigured.base}/health/ready`); expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'not_ready', checks: { postgres: true, sqs: false } });
    expect((await readiness()).status).toBe(200);
    expect(misconfigured.child.records.some(record => record.event === 'dependency_check_failed')).toBe(true);
  }, 10_000);

  test('simultaneous log, metric-update and exporter failures preserve financial commit and queue acknowledgement', async () => {
    const wallet = await open(); const worker = await fixture.start('worker');
    await Promise.all([api.child.breakObservability(), worker.child.breakObservability()]);
    const body = input(wallet); expect((await submit(body, 'instrumentation-outage')).status).toBe(200);
    expect((await readiness()).status).toBe(200); expect((await fetch(`${api.base}/health/live`)).status).toBe(200);
    expect((await fetch(`${api.base}/metrics`)).status).toBe(503);
    const id = crypto.randomUUID(); await fixture.sqs.send(new SendMessageCommand({ QueueUrl: fixture.inputUrl, MessageGroupId: wallet.id,
      MessageDeduplicationId: id, MessageBody: JSON.stringify({ messageId: id, type: 'WagerTransactionRequested', occurredAt: new Date().toISOString(),
        data: { ...body, idempotencyKey: body.externalTransactionId } }) }));
    await eventually(async () => (await fixture.client.query('SELECT processed_at FROM wagering.inbox_messages WHERE message_id=$1', [id])).rows[0]?.processed_at !== undefined);
    await eventually(async () => (await fixture.client.query('SELECT count(*) FROM wagering.outbox_messages WHERE published_at IS NULL')).rows[0].count === '0');
    expect(await (await audit(wallet.id)).json()).toMatchObject({ consistent: true, checkedEntries: 2, storedBalance: { amount: '80.00' } });
    expect((await fixture.client.query('SELECT count(*) FROM wagering.wager_transactions WHERE wallet_id=$1', [wallet.id])).rows[0].count).toBe('2');
    expect(api.child.process.exitCode).toBeNull(); expect(worker.child.process.exitCode).toBeNull();
  }, 15_000);
});
