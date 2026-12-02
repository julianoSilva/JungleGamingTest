import 'reflect-metadata';
import { fetch } from '../auth/financial-client';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ReceiveMessageCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { MikroORM } from '@mikro-orm/postgresql';
import { createRecoveryFixture } from './recovery-fixture';
import { RecoveryProcess } from './recovery-process';
import { createOrm } from '../../src/shared/infrastructure/persistence/orm';
import { WalletService } from '../../src/modules/wallets/application/wallet-service';
import { PostgresWalletStore } from '../../src/modules/wallets/infrastructure/postgres-wallet-store';
import { ProcessWager } from '../../src/modules/wagering/application/process-wager';
import { PostgresWagerProcessingStore } from '../../src/modules/wagering/infrastructure/postgres-wager-processing-store';
import { SqsWagerConsumer } from '../../src/modules/wagering/infrastructure/sqs-wager-consumer';
import { SqsWorkerRuntime } from '../../src/modules/wagering/infrastructure/sqs-worker-runtime';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module';
import { createLocalJWKSet, jwtVerify, SignJWT } from 'jose';
import { fixtureIssuer, fixtureKey, fixtureJwks } from '../auth/signed-fixture';
import { ApplicationError } from '../../src/shared/application/application-error';

describe.skipIf(!process.env.TEST_DATABASE_URL || !process.env.TEST_SQS_ENDPOINT)('SQS/PostgreSQL recovery acceptance', () => {
  let fixture: Awaited<ReturnType<typeof createRecoveryFixture>>;
  let orm: MikroORM;
  let processor: ProcessWager;
  let wallets: WalletService;
  let consumer: SqsWagerConsumer;
  let children: RecoveryProcess[];
  beforeEach(async () => {
    children = []; fixture = await createRecoveryFixture(); orm = await createOrm(fixture.url);
    wallets = new WalletService(new PostgresWalletStore(orm));
    processor = new ProcessWager(new PostgresWagerProcessingStore(orm)); consumer = makeConsumer();
  }, 30_000);
  afterEach(async () => {
    try {
      await Promise.all(children.map((child) => child.kill()));
      const audit = await fixture.client.query(`SELECT w.id FROM wagering.wallets w WHERE balance < 0 OR balance <>
        (SELECT COALESCE(sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END),0)
         FROM wagering.wallet_ledger_entries WHERE wallet_id=w.id)`);
      expect(audit.rows).toEqual([]);
    } finally { try { await orm?.close(true); } finally { await fixture?.dispose(); } }
  }, 20_000);
  function makeConsumer(executor: Pick<ProcessWager, 'execute'> = processor) {
    return new SqsWagerConsumer(fixture.sqs, executor, { inputQueueUrl: fixture.inputUrl, dlqUrl: fixture.dlqUrl,
      visibilitySeconds: 2, waitSeconds: 1, retryMaximumSeconds: 1 });
  }
  const open = (amount = '100') => wallets.create(crypto.randomUUID(), { amount, currency: 'BRL' });
  type TestWallet = Awaited<ReturnType<typeof open>>;
  function envelope(wallet: TestWallet, kind = 'BET', amount = '20') {
    const externalTransactionId = crypto.randomUUID();
    return { messageId: crypto.randomUUID(), type: 'WagerTransactionRequested', occurredAt: new Date().toISOString(),
      data: { providerId: 'provider-a', externalTransactionId, idempotencyKey: `provider-a:${externalTransactionId}`,
        playerId: wallet.playerId, walletId: wallet.id, roundId: 'round', gameId: 'game', kind, money: { amount, currency: 'BRL' } } };
  }
  async function send(body: unknown, group = crypto.randomUUID()) {
    await fixture.sqs.send(new SendMessageCommand({ QueueUrl: fixture.inputUrl, MessageBody: typeof body === 'string' ? body : JSON.stringify(body),
      MessageGroupId: group, MessageDeduplicationId: crypto.randomUUID() }));
  }
  async function snapshot(walletId: string) {
    const row = (await fixture.client.query(`SELECT balance,version,
      (SELECT count(*) FROM wagering.wager_transactions WHERE wallet_id=$1) AS transactions,
      (SELECT count(*) FROM wagering.wallet_ledger_entries WHERE wallet_id=$1) AS ledger,
      (SELECT array_agg(id ORDER BY id) FROM wagering.outbox_messages WHERE aggregate_id=$1) AS events
      FROM wagering.wallets WHERE id=$1`, [walletId])).rows[0];
    const inbox = (await fixture.client.query(`SELECT consumer_name,message_id,payload_hash,processed_at::text
      FROM wagering.inbox_messages ORDER BY message_id`)).rows;
    return { ...row, inbox };
  }
  async function poll() {
    for (let index = 0; index < 8; index++) { const result = await consumer.pollOnce(); if (result !== 'empty') return result; }
    throw new Error('No redelivered SQS message within test deadline');
  }
  async function emptySource() {
    const result = await fixture.sqs.send(new ReceiveMessageCommand({ QueueUrl: fixture.inputUrl, WaitTimeSeconds: 0 }));
    expect(result.Messages ?? []).toEqual([]);
  }
  async function dlqReason() {
    const result = await fixture.sqs.send(new ReceiveMessageCommand({ QueueUrl: fixture.dlqUrl,
      WaitTimeSeconds: 1, MessageAttributeNames: ['All'] }));
    expect(result.Messages).toHaveLength(1);
    return result.Messages![0]!.MessageAttributes?.FailureCode?.StringValue;
  }

  test('acknowledges only after wallet, transaction, ledger, inbox, and outbox commit together', async () => {
    const wallet = await open(); const message = envelope(wallet); await send(message);
    expect(await poll()).toBe('acknowledged');
    const state = await snapshot(wallet.id);
    expect(state).toMatchObject({ balance: '80.00', version: 2, transactions: '2', ledger: '2' });
    expect(state.events).toHaveLength(4); expect(state.inbox).toHaveLength(1);
    expect(state.inbox[0].message_id).toBe(message.messageId); expect(state.inbox[0].processed_at).not.toBeNull();
    await emptySource();
  });
  test('trusted accepted work survives initiating token expiry, grant revocation and consumer recovery', async () => {
    const wallet = await open(); const message = envelope(wallet);
    const now = Math.floor(Date.now() / 1000); const admittedAt = now - 90;
    // Use explicit JWT verification times, avoiding a five-minute wall-clock wait or global clock mocks.
    const token = await new SignJWT({ typ: 'Bearer', azp: 'provider-a', caller_type: 'provider', provider_id: 'provider-a' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: 'financial-fixture' })
      .setIssuer(fixtureIssuer).setAudience('wagering-api').setSubject('accepted-provider')
      .setIssuedAt(now - 120).setExpirationTime(now - 60).sign(fixtureKey);
    const publicKey = fixtureJwks.keys[0]!;
    if (!publicKey.kty || !publicKey.n || !publicKey.e) throw new Error('Incomplete fixture public key');
    const keys = createLocalJWKSet({ keys: [{ kty: publicKey.kty, n: publicKey.n, e: publicKey.e, kid: publicKey.kid }] });
    await jwtVerify(token, keys, { issuer: fixtureIssuer, audience: 'wagering-api', currentDate: new Date(admittedAt * 1000) });
    await expect(jwtVerify(token, keys, { issuer: fixtureIssuer, audience: 'wagering-api' }))
      .rejects.toMatchObject({ code: 'ERR_JWT_EXPIRED' });
    message.occurredAt = new Date(admittedAt * 1000).toISOString();
    expect(JSON.stringify(message)).not.toContain(token);
    await send(message);
    await fixture.client.query('DELETE FROM wagering.provider_wallet_access WHERE wallet_id=$1', [wallet.id]);
    const before = await snapshot(wallet.id);
    consumer = makeConsumer({ async execute() { throw new ApplicationError('STORAGE_UNAVAILABLE', 'Test retry'); } });
    expect(await poll()).toBe('retry');
    expect(await snapshot(wallet.id)).toEqual(before);
    const recoveredOrm = await createOrm(fixture.url);
    try {
      consumer = makeConsumer(new ProcessWager(new PostgresWagerProcessingStore(recoveredOrm)));
      expect(await poll()).toBe('acknowledged');
      const after = await snapshot(wallet.id);
      expect(after).toMatchObject({ balance: '80.00', version: 2, transactions: '2', ledger: '2' });
      expect(after.inbox).toHaveLength(1); expect(after.events).toHaveLength(4);
      await send(message); expect(await poll()).toBe('acknowledged');
      expect(await snapshot(wallet.id)).toEqual(after);
    } finally { await recoveredOrm.close(true); }
  });
  test('two consumers receiving duplicate application message IDs produce one inbox and debit', async () => {
    const wallet = await open(); const message = envelope(wallet);
    await send(message); await send({ ...message, correlationId: 'changed-context', occurredAt: '2026-01-01T00:00:00.000Z' });
    const results = await Promise.all([consumer.pollOnce(), makeConsumer().pollOnce()]);
    expect(results).toEqual(['acknowledged', 'acknowledged']);
    const state = await snapshot(wallet.id);
    expect(state).toMatchObject({ balance: '80.00', version: 2, transactions: '2', ledger: '2' });
    expect(state.events).toHaveLength(4); expect(state.inbox).toHaveLength(1);
    await emptySource();
  });
  test('different message IDs for the same operation share the saved result and record both deliveries', async () => {
    const wallet = await open(); const message = envelope(wallet); await send(message); expect(await poll()).toBe('acknowledged');
    const original = await snapshot(wallet.id);
    await send({ ...message, messageId: crypto.randomUUID() }); expect(await poll()).toBe('acknowledged');
    const state = await snapshot(wallet.id);
    expect(state.inbox).toHaveLength(2); expect(state.events).toEqual(original.events);
    expect(state).toMatchObject({ balance: '80.00', version: 2, transactions: '2', ledger: '2' });
  });
  test('queue and direct application submissions share the same persistent operation identity', async () => {
    const wallet = await open(); const message = envelope(wallet);
    const { idempotencyKey, ...business } = message.data;
    const original = await processor.execute(business, idempotencyKey, { correlationId: 'direct-submission' });
    const before = await snapshot(wallet.id);
    await send(message); expect(await poll()).toBe('acknowledged');
    const after = await snapshot(wallet.id);
    expect(after.inbox).toHaveLength(1); expect(after.events).toEqual(before.events);
    expect(after).toMatchObject({ balance: '80.00', version: 2, transactions: '2', ledger: '2' });
    expect(await processor.execute(business, idempotencyKey, { correlationId: 'direct-replay' })).toEqual({ ...original, idempotentReplay: true });
    expect(await snapshot(wallet.id)).toEqual(after);
  });
  test('HTTP and SQS submissions converge on the same saved outcome without duplicate financial effects', async () => {
    const wallet = await open(); const message = envelope(wallet);
    const previous = process.env.DATABASE_URL;
    let app: Awaited<ReturnType<typeof NestFactory.create>>;
    try {
      process.env.DATABASE_URL = fixture.url;
      app = await NestFactory.create(AppModule, { logger: false }); await app.listen(0, '127.0.0.1');
    } finally { if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous; }
    try {
      const base = await app.getUrl(); const { idempotencyKey, ...body } = message.data;
      const submit = () => fetch(`${base}/wagering/transactions`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey }, body: JSON.stringify(body) });
      const original = await submit(); expect(original.status).toBe(200);
      const result = await original.json() as Record<string, unknown>;
      await send(message); expect(await poll()).toBe('acknowledged');
      const before = await snapshot(wallet.id);
      expect(before).toMatchObject({ balance: '80.00', version: 2, transactions: '2', ledger: '2' });
      expect(before.inbox).toHaveLength(1); expect(before.events).toHaveLength(4);
      const replay = await submit(); expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual({ ...result, idempotentReplay: true });
      expect(await snapshot(wallet.id)).toEqual(before); await emptySource();
    } finally { await app.close(); }
  });
  test('reusing a processed message ID with another key goes to DLQ without changing its outcome', async () => {
    const wallet = await open(); const message = envelope(wallet); await send(message); await poll();
    const before = await snapshot(wallet.id);
    await send({ ...message, data: { ...message.data, idempotencyKey: 'different-key' } });
    expect(await poll()).toBe('dlq'); expect(await dlqReason()).toBe('INBOX_CONFLICT');
    expect(await snapshot(wallet.id)).toEqual(before); await emptySource();
  });
  test('invalid input goes directly to DLQ; business rejection is durably acknowledged instead', async () => {
    const wallet = await open('10'); await send('not-json');
    expect(await poll()).toBe('dlq'); expect(await dlqReason()).toBe('INVALID_INPUT');
    await send(envelope(wallet)); expect(await poll()).toBe('acknowledged');
    const state = await snapshot(wallet.id);
    expect(state).toMatchObject({ balance: '10.00', version: 1, transactions: '2', ledger: '1' });
    expect(state.inbox).toHaveLength(1);
    const rejected = await fixture.client.query("SELECT status,failure_code FROM wagering.wager_transactions WHERE kind='BET'");
    expect(rejected.rows).toEqual([{ status: 'REJECTED', failure_code: 'INSUFFICIENT_FUNDS' }]); await emptySource();
  });
  test('missing references are acknowledged only after the durable reference schedule and inbox commit', async () => {
    const wallet = await open(); const message = { ...envelope(wallet, 'REFUND'), data: {
      ...envelope(wallet, 'REFUND').data, referenceExternalTransactionId: 'missing-bet' } };
    await send(message); expect(await poll()).toBe('acknowledged');
    const state = await snapshot(wallet.id);
    expect(state).toMatchObject({ balance: '100.00', version: 1, transactions: '2', ledger: '1' });
    expect(state.inbox).toHaveLength(1);
    const pending = await fixture.client.query("SELECT status,next_attempt_at,reference_expires_at FROM wagering.wager_transactions WHERE kind='REFUND'");
    expect(pending.rows[0].status).toBe('PENDING_REFERENCE'); expect(pending.rows[0].next_attempt_at).not.toBeNull();
    expect(pending.rows[0].reference_expires_at).not.toBeNull(); await emptySource();
  });
  test('failure while completing the inbox rolls back every financial record and redelivery succeeds', async () => {
    const wallet = await open(); const message = envelope(wallet); await send(message);
    await fixture.client.query(`CREATE SEQUENCE wagering.test_inbox_reached;
      CREATE FUNCTION wagering.test_inbox_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM nextval('wagering.test_inbox_reached'); RAISE EXCEPTION 'Injected inbox completion failure'; END; $$;
      CREATE TRIGGER test_inbox_failure BEFORE UPDATE ON wagering.inbox_messages FOR EACH ROW EXECUTE FUNCTION wagering.test_inbox_failure()`);
    try {
      expect(await poll()).toBe('retry');
      expect((await fixture.client.query('SELECT is_called FROM wagering.test_inbox_reached')).rows[0].is_called).toBe(true);
      const failed = await snapshot(wallet.id);
      expect(failed).toMatchObject({ balance: '100.00', version: 1, transactions: '1', ledger: '1', inbox: [] });
      expect(failed.events).toHaveLength(2);
    } finally { await fixture.client.query('DROP TRIGGER test_inbox_failure ON wagering.inbox_messages; DROP FUNCTION wagering.test_inbox_failure()'); }
    expect(await poll()).toBe('acknowledged');
    const state = await snapshot(wallet.id);
    expect(state).toMatchObject({ balance: '80.00', version: 2, transactions: '2', ledger: '2' });
    expect(state.inbox).toHaveLength(1); expect(state.events).toHaveLength(4); await emptySource();
  }, 15_000);
  test('bounded transient retries end in DLQ without a FAILED record or a stranded inbox', async () => {
    const wallet = await open(); await send(envelope(wallet));
    await fixture.client.query(`CREATE FUNCTION wagering.test_storage_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Injected infrastructure fault'; END; $$;
      CREATE TRIGGER test_storage_failure BEFORE INSERT ON wagering.wager_transactions FOR EACH ROW EXECUTE FUNCTION wagering.test_storage_failure()`);
    try {
      for (let attempt = 1; attempt <= 5; attempt++) expect(await poll()).toBe(attempt === 5 ? 'dlq' : 'retry');
      expect(await dlqReason()).toBe('RETRY_EXHAUSTED');
      const state = await snapshot(wallet.id);
      expect(state).toMatchObject({ balance: '100.00', version: 1, transactions: '1', ledger: '1', inbox: [] });
      expect(state.events).toHaveLength(2); await emptySource();
    } finally { await fixture.client.query('DROP TRIGGER test_storage_failure ON wagering.wager_transactions; DROP FUNCTION wagering.test_storage_failure()'); }
  }, 20_000);
  test('visibility heartbeat protects in-flight work and shutdown drains it before acknowledgement', async () => {
    const wallet = await open(); await send(envelope(wallet));
    let committed!: () => void; const reached = new Promise<void>((resolve) => { committed = resolve; });
    let finish!: () => void; const release = new Promise<void>((resolve) => { finish = resolve; });
    const draining = makeConsumer({ execute: async (...args: Parameters<ProcessWager['execute']>) => {
      const result = await processor.execute(...args); committed(); await release; return result;
    } });
    const controller = new AbortController(); const running = draining.run(controller.signal);
    try {
      await reached; await Bun.sleep(2500); // Longer than the original two-second visibility timeout.
      await emptySource(); controller.abort(); finish(); await running;
      const state = await snapshot(wallet.id);
      expect(state).toMatchObject({ balance: '80.00', transactions: '2', ledger: '2' });
      expect(state.inbox).toHaveLength(1); await emptySource();
    } finally { finish(); controller.abort(); await running; }
  }, 15_000);
  test('the Nest worker runtime polls real queues and shuts down cleanly with its database resources', async () => {
    const wallet = await open(); const message = envelope(wallet);
    const { idempotencyKey: _key, ...business } = message.data;
    const pending = await processor.execute({ ...business, kind: 'REFUND', externalTransactionId: crypto.randomUUID(),
      referenceExternalTransactionId: business.externalTransactionId }, crypto.randomUUID(), { correlationId: wallet.id });
    expect(pending.status).toBe('PENDING_REFERENCE'); await send(message);
    const settings = { DATABASE_URL: fixture.url, SQS_ENDPOINT: fixture.endpoint,
      SQS_INPUT_QUEUE_NAME: fixture.inputUrl.split('/').at(-1)!, SQS_DLQ_NAME: fixture.dlqUrl.split('/').at(-1)!,
      SQS_EVENTS_QUEUE_NAME: fixture.eventsUrl.split('/').at(-1)!,
      WORKER_METRICS_PORT: '0',
      AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test' };
    const previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
    let runtime: SqsWorkerRuntime;
    try { Object.assign(process.env, settings); runtime = await SqsWorkerRuntime.create(); }
    finally { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
    @Module({ providers: [{ provide: SqsWorkerRuntime, useValue: runtime }] })
    class TestWorkerModule {}
    const app = await NestFactory.createApplicationContext(TestWorkerModule, { logger: false });
    try {
      let processed = false; const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const state = await snapshot(wallet.id);
        const recovered = await fixture.client.query(`SELECT status FROM wagering.wager_transactions WHERE id=$1`, [pending.transactionId]);
        const unpublished = await fixture.client.query('SELECT count(*) FROM wagering.outbox_messages WHERE published_at IS NULL');
        if (state.inbox.length === 1 && state.inbox[0].processed_at !== null &&
          recovered.rows[0].status === 'PROCESSED' && unpublished.rows[0].count === '0') { processed = true; break; }
        await Bun.sleep(20);
      }
      expect(processed).toBe(true);
    } finally { await app.close(); }
    expect(await snapshot(wallet.id)).toMatchObject({ balance: '100.00', transactions: '3', ledger: '3' });
    await emptySource();
  }, 15_000);
  test('a temporary broker outage leaves the message queued and the polling loop recovers', async () => {
    const wallet = await open(); await send(envelope(wallet));
    let online = false; let attempted!: () => void;
    const reached = new Promise<void>((resolve) => { attempted = resolve; });
    // Fault-inject transport availability without stopping the user's LocalStack service.
    // Once online, every request is forwarded to the actual test queues in LocalStack.
    const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async (request) => {
      if (!online) { attempted(); return new Response('unavailable', { status: 503 }); }
      const target = new URL(new URL(request.url).pathname, fixture.endpoint);
      return fetch(target, { method: request.method, headers: request.headers, body: await request.arrayBuffer() });
    } });
    const transport = new SQSClient({ endpoint: proxy.url.toString(), region: 'us-east-1',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, maxAttempts: 1,
      requestHandler: { requestTimeout: 3000 } });
    const recovering = new SqsWagerConsumer(transport, processor, { inputQueueUrl: fixture.inputUrl,
      dlqUrl: fixture.dlqUrl, visibilitySeconds: 2, waitSeconds: 1 });
    const controller = new AbortController(); const running = recovering.run(controller.signal);
    try {
      await reached;
      expect(await snapshot(wallet.id)).toMatchObject({ balance: '100.00', version: 1, transactions: '1', ledger: '1', inbox: [] });
      online = true;
      let processed = false; const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        if ((await snapshot(wallet.id)).balance === '80.00') { processed = true; break; }
        await Bun.sleep(20);
      }
      expect(processed).toBe(true);
    } finally { controller.abort(); await running; transport.destroy(); await proxy.stop(true); }
    expect(await snapshot(wallet.id)).toMatchObject({ balance: '80.00', version: 2, transactions: '2', ledger: '2' });
    await emptySource();
  }, 15_000);
  test('killing a consumer after commit before acknowledgement redelivers and replays without any new effects', async () => {
    const wallet = await open(); await send(envelope(wallet));
    const child = new RecoveryProcess(fixture, true); children.push(child);
    const ready = await child.waitFor('ready'); expect(ready.pid).not.toBe(process.pid);
    child.poll(); await child.waitFor('committed');
    const committed = await snapshot(wallet.id);
    expect(committed).toMatchObject({ balance: '80.00', version: 2, transactions: '2', ledger: '2' });
    expect(committed.inbox).toHaveLength(1); expect(committed.inbox[0].processed_at).not.toBeNull();
    await child.kill();
    const replacement = new RecoveryProcess(fixture); children.push(replacement); await replacement.waitFor('ready');
    // Let the real queue visibility expire; the replacement must receive the original message.
    for (let attempt = 0; attempt < 4; attempt++) {
      replacement.poll(); const result = await replacement.waitFor('polled');
      if (result.result === 'acknowledged') break;
      expect(result.result).toBe('empty'); if (attempt === 3) throw new Error('No recovery redelivery');
    }
    expect(await snapshot(wallet.id)).toEqual(committed); await emptySource();
  }, 20_000);
  test('killing a consumer before commit rolls back inbox and finance; queue redelivery applies once', async () => {
    const wallet = await open(); const before = await snapshot(wallet.id); await send(envelope(wallet));
    const lockId = BigInt(`0x${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`).toString();
    await fixture.client.query(`CREATE FUNCTION wagering.test_commit_gate() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(TG_ARGV[0]::bigint); RETURN NEW; END; $$;
      CREATE TRIGGER test_commit_gate BEFORE INSERT ON wagering.wager_transactions FOR EACH ROW EXECUTE FUNCTION wagering.test_commit_gate('${lockId}')`);
    await fixture.client.query('SELECT pg_advisory_lock($1::bigint)', [lockId]);
    const child = new RecoveryProcess(fixture); children.push(child); const ready = await child.waitFor('ready'); child.poll();
    try {
      let blocked = false; const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        const wait = await fixture.client.query("SELECT pid FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock'", [ready.databasePid]);
        if (wait.rowCount === 1) { blocked = true; break; } await Bun.sleep(10);
      }
      expect(blocked).toBe(true); await child.kill(); expect(await snapshot(wallet.id)).toEqual(before);
    } finally {
      await child.kill(); await fixture.client.query('SELECT pg_advisory_unlock($1::bigint)', [lockId]);
      await fixture.client.query('DROP TRIGGER test_commit_gate ON wagering.wager_transactions; DROP FUNCTION wagering.test_commit_gate()');
    }
    expect(await poll()).toBe('acknowledged');
    const recovered = await snapshot(wallet.id);
    expect(recovered).toMatchObject({ balance: '80.00', version: 2, transactions: '2', ledger: '2' });
    expect(recovered.inbox).toHaveLength(1); expect(recovered.events).toHaveLength(4); await emptySource();
  }, 20_000);
});
