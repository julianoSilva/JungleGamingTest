import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { GetQueueAttributesCommand, ReceiveMessageCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import type { MikroORM } from '@mikro-orm/postgresql';
import { createRecoveryFixture } from './recovery-fixture';
import { RecoveryProcess } from './recovery-process';
import { createOrm } from '../../src/shared/infrastructure/persistence/orm';
import { WalletService } from '../../src/modules/wallets/application/wallet-service';
import { PostgresWalletStore } from '../../src/modules/wallets/infrastructure/postgres-wallet-store';
import { ProcessWager } from '../../src/modules/wagering/application/process-wager';
import { SqsWagerConsumer } from '../../src/modules/wagering/infrastructure/sqs-wager-consumer';
import { PostgresWagerProcessingStore } from '../../src/modules/wagering/infrastructure/postgres-wager-processing-store';
import { ApplicationError } from '../../src/shared/application/application-error';

describe.skipIf(!process.env.TEST_DATABASE_URL || !process.env.TEST_SQS_ENDPOINT)('SQS fleet and shutdown hardening', () => {
  let fixture: Awaited<ReturnType<typeof createRecoveryFixture>>;
  let orm: MikroORM; let wallets: WalletService; let processor: ProcessWager; let children: RecoveryProcess[];
  beforeEach(async () => {
    children = []; fixture = await createRecoveryFixture(); orm = await createOrm(fixture.url);
    wallets = new WalletService(new PostgresWalletStore(orm)); processor = new ProcessWager(new PostgresWagerProcessingStore(orm));
  }, 30_000);
  afterEach(async () => {
    try {
      await Promise.all(children.map((child) => child.kill()));
      const audit = await fixture.client.query(`SELECT w.id FROM wagering.wallets w WHERE balance < 0 OR balance <>
        (SELECT COALESCE(sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END),0)
         FROM wagering.wallet_ledger_entries WHERE wallet_id=w.id)`);
      expect(audit.rows).toEqual([]);
      expect((await fixture.client.query('SELECT message_id FROM wagering.inbox_messages WHERE processed_at IS NULL')).rows).toEqual([]);
      const ledger = await fixture.client.query(`SELECT t.id FROM wagering.wager_transactions t
        LEFT JOIN wagering.wallet_ledger_entries l ON l.transaction_id=t.id AND l.wallet_id=t.wallet_id
        GROUP BY t.id HAVING count(l.id) <> CASE WHEN t.status='PROCESSED' AND t.kind<>'LOSS' THEN 1 ELSE 0 END`);
      expect(ledger.rows).toEqual([]);
    } finally { try { await orm?.close(true); } finally { await fixture?.dispose(); } }
  }, 20_000);
  const open = () => wallets.create(crypto.randomUUID(), { amount: '100.00', currency: 'BRL' });
  type TestWallet = Awaited<ReturnType<typeof open>>;
  function envelope(wallet: TestWallet, amount = '20.00') {
    const id = crypto.randomUUID();
    return { messageId: crypto.randomUUID(), type: 'WagerTransactionRequested', occurredAt: new Date().toISOString(), data: {
      providerId: 'provider-a', externalTransactionId: id, idempotencyKey: `provider-a:${id}`, walletId: wallet.id, playerId: wallet.playerId,
      kind: 'BET', roundId: 'round', gameId: 'game', money: { amount, currency: 'BRL' },
    } };
  }
  const send = (body: unknown, group: string = crypto.randomUUID()) => fixture.sqs.send(new SendMessageCommand({ QueueUrl: fixture.inputUrl,
    MessageBody: typeof body === 'string' ? body : JSON.stringify(body), MessageGroupId: group, MessageDeduplicationId: crypto.randomUUID() }));
  const makeConsumer = (executor: Pick<ProcessWager, 'execute'> = processor) => new SqsWagerConsumer(fixture.sqs, executor,
    { inputQueueUrl: fixture.inputUrl, dlqUrl: fixture.dlqUrl, waitSeconds: 1, visibilitySeconds: 2, retryMaximumSeconds: 1 });
  async function poll(consumer = makeConsumer()) {
    for (let index = 0; index < 8; index++) { const result = await consumer.pollOnce(); if (result !== 'empty') return result; }
    throw new Error('No queue delivery');
  }
  async function snapshot(walletId: string) {
    const wallet = (await fixture.client.query(`SELECT balance,version,
      (SELECT count(*) FROM wagering.wager_transactions WHERE wallet_id=$1) AS transactions,
      (SELECT count(*) FROM wagering.wallet_ledger_entries WHERE wallet_id=$1) AS ledger,
      (SELECT array_agg(id ORDER BY id) FROM wagering.outbox_messages WHERE aggregate_id=$1) AS events
      FROM wagering.wallets WHERE id=$1`, [walletId])).rows[0];
    const inbox = (await fixture.client.query('SELECT message_id,payload_hash,processed_at::text FROM wagering.inbox_messages ORDER BY message_id')).rows;
    return { ...wallet, inbox };
  }
  async function queueCount(url: string) {
    const response = await fixture.sqs.send(new GetQueueAttributesCommand({ QueueUrl: url,
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'] }));
    return Number(response.Attributes?.ApproximateNumberOfMessages ?? '0') + Number(response.Attributes?.ApproximateNumberOfMessagesNotVisible ?? '0');
  }
  async function drained() {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) { if (await queueCount(fixture.inputUrl) === 0) return; await Bun.sleep(25); }
    throw new Error('Fleet did not drain its queue');
  }
  async function child(hold = false, graceMs = 100) {
    const process = new RecoveryProcess(fixture, hold, { continuous: true, graceMs }); children.push(process);
    const ready = await process.waitFor('ready'); return { process, ready };
  }
  test('three independent continuous consumers handle 50 duplicate deliveries with one inbox and debit', async () => {
    const wallet = await open(); const message = envelope(wallet);
    const fleet = await Promise.all([child(), child(), child()]);
    expect(new Set(fleet.map((worker) => worker.ready.pid)).size).toBe(3);
    expect(new Set(fleet.map((worker) => worker.ready.databasePid)).size).toBe(3);
    await fixture.client.query('BEGIN');
    await fixture.client.query('SELECT id FROM wagering.wallets WHERE id=$1 FOR UPDATE', [wallet.id]);
    try {
      await Promise.all(Array.from({ length: 50 }, () => send(message)));
      let waiting = false; const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        await fixture.client.query('SELECT pg_stat_clear_snapshot()');
        const locks = await fixture.client.query("SELECT pid FROM pg_stat_activity WHERE pid=ANY($1::integer[]) AND wait_event_type='Lock'",
          [fleet.map((worker) => worker.ready.databasePid)]);
        if (locks.rowCount === 3) { waiting = true; break; } await Bun.sleep(10);
      }
      expect(waiting).toBe(true);
    } finally { await fixture.client.query('ROLLBACK'); }
    await drained(); await Promise.all(fleet.map((worker) => worker.process.stop()));
    const state = await snapshot(wallet.id);
    expect(state).toMatchObject({ balance: '80.00', version: 2, transactions: '2', ledger: '2' });
    expect(state.inbox).toHaveLength(1); expect(state.inbox[0].processed_at).not.toBeNull();
    expect(state.events).toHaveLength(4); expect(await queueCount(fixture.dlqUrl)).toBe(0);
  }, 25_000);
  test('a three-process fleet applies competing wagers on independent wallets without broker-order assumptions', async () => {
    const group = await Promise.all([open(), open(), open()]); const fleet = await Promise.all([child(), child(), child()]);
    await Promise.all(group.flatMap((wallet) => [send(envelope(wallet, '80.00')), send(envelope(wallet, '80.00'))]));
    await drained(); await Promise.all(fleet.map((worker) => worker.process.stop()));
    for (const wallet of group) {
      expect(await snapshot(wallet.id)).toMatchObject({ balance: '20.00', version: 2, transactions: '3', ledger: '2' });
      const statuses = await fixture.client.query("SELECT status FROM wagering.wager_transactions WHERE wallet_id=$1 AND kind='BET' ORDER BY status", [wallet.id]);
      expect(statuses.rows).toEqual([{ status: 'PROCESSED' }, { status: 'REJECTED' }]);
    }
    expect(await queueCount(fixture.dlqUrl)).toBe(0);
  }, 25_000);
  test('forced shutdown returns a committed but never-resolving handler receipt promptly without another heartbeat or ack', async () => {
    const wallet = await open(); const worker = await child(true); await send(envelope(wallet));
    await worker.process.waitFor('committed'); const committed = await snapshot(wallet.id);
    await worker.process.stop(); // Must not await the deliberately unresolved processing promise forever.
    expect(await snapshot(wallet.id)).toEqual(committed);
    expect(await poll()).toBe('acknowledged'); expect(await snapshot(wallet.id)).toEqual(committed);
    expect(await queueCount(fixture.dlqUrl)).toBe(0);
  }, 15_000);
  test('forced shutdown during an open blocked SQL transaction exits within the deadline and redelivers safely', async () => {
    const wallet = await open(); const before = await snapshot(wallet.id); const worker = await child();
    await fixture.client.query('BEGIN'); await fixture.client.query('SELECT id FROM wagering.wallets WHERE id=$1 FOR UPDATE', [wallet.id]);
    try {
      await send(envelope(wallet)); let blocked = false; const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        await fixture.client.query('SELECT pg_stat_clear_snapshot()');
        const state = await fixture.client.query("SELECT pid FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock'", [worker.ready.databasePid]);
        if (state.rowCount === 1) { blocked = true; break; } await Bun.sleep(10);
      }
      expect(blocked).toBe(true); await worker.process.stop();
    } finally { await worker.process.kill(); await fixture.client.query('ROLLBACK'); }
    expect(await snapshot(wallet.id)).toEqual(before); expect(await poll()).toBe('acknowledged');
    expect(await snapshot(wallet.id)).toMatchObject({ balance: '80.00', version: 2, transactions: '2', ledger: '2' });
  }, 15_000);
  test('graceful stop drains one in-flight delivery, renews visibility, and does not receive the next group message', async () => {
    const wallet = await open(); const worker = await child(true, 5000);
    await send(envelope(wallet), wallet.id); await worker.process.waitFor('committed');
    await send(envelope(wallet), wallet.id); worker.process.beginStop(); await worker.process.waitFor('stopping');
    await Bun.sleep(2500);
    const invisible = await fixture.sqs.send(new ReceiveMessageCommand({ QueueUrl: fixture.inputUrl, WaitTimeSeconds: 0 }));
    expect(invisible.Messages ?? []).toEqual([]);
    worker.process.finish(); await worker.process.stopped();
    expect(await snapshot(wallet.id)).toMatchObject({ balance: '80.00', version: 2, transactions: '2', ledger: '2' });
    expect(await poll()).toBe('acknowledged');
    expect(await snapshot(wallet.id)).toMatchObject({ balance: '60.00', version: 3, transactions: '3', ledger: '3' });
  }, 15_000);

  test.each([false, true])('release wins against a delayed heartbeat and late handler completion (throws=%s)', async (throws) => {
    const wallet = await open(); await send(envelope(wallet));
    let complete!: () => void; const finish = new Promise<void>((resolve) => { complete = resolve; });
    let committed!: () => void; const reached = new Promise<void>((resolve) => { committed = resolve; });
    let pulse!: () => void; const heartbeat = new Promise<void>((resolve) => { pulse = resolve; });
    let resumePulse!: () => void; const resumed = new Promise<void>((resolve) => { resumePulse = resolve; });
    let delayed = false; let deletes = 0; const visibility: number[] = [];
    fixture.sqs.middlewareStack.add((next, context) => async (args) => {
      if (context.commandName === 'DeleteMessageCommand') deletes++;
      const output = await next(args);
      const command = args.input as { VisibilityTimeout?: number };
      if (context.commandName === 'ChangeMessageVisibilityCommand') {
        visibility.push(command.VisibilityTimeout!);
        if (!delayed && command.VisibilityTimeout! > 0) { delayed = true; pulse(); await resumed; }
      }
      return output;
    }, { step: 'initialize', name: 'delayHeartbeatConfirmation' });
    const consumer = makeConsumer({ execute: async (...args: Parameters<ProcessWager['execute']>) => {
      const result = await processor.execute(...args); committed(); await finish;
      if (throws) throw new ApplicationError('INVALID_INPUT', 'Late handler fault');
      return result;
    } });
    const work = consumer.pollOnce();
    try {
      await reached; const before = await snapshot(wallet.id); await heartbeat;
      const releasing = consumer.releaseInFlight(); complete(); resumePulse(); await releasing;
      expect(await work).toBe('retry'); expect(deletes).toBe(0); expect(visibility.at(-1)).toBe(0);
      expect(await poll()).toBe('acknowledged'); expect(await snapshot(wallet.id)).toEqual(before);
      expect(await queueCount(fixture.dlqUrl)).toBe(0);
    } finally { complete(); resumePulse(); await work; }
  }, 15_000);
  test.each(['before', 'after'])('lost acknowledgement %s broker deletion never creates a spurious DLQ record', async (phase) => {
    const wallet = await open(); const message = envelope(wallet); await send(message); let fail = true;
    fixture.sqs.middlewareStack.add((next, context) => async (args) => {
      if (context.commandName === 'DeleteMessageCommand' && fail) {
        fail = false; if (phase === 'after') await next(args); throw new Error('Injected lost acknowledgement');
      }
      return next(args);
    }, { step: 'initialize', name: 'lostAckConfirmation' });
    expect(await poll()).toBe('retry'); const committed = await snapshot(wallet.id);
    if (phase === 'before') expect(await poll()).toBe('acknowledged');
    else { expect(await queueCount(fixture.inputUrl)).toBe(0); await send(message); expect(await poll()).toBe('acknowledged'); }
    expect(await snapshot(wallet.id)).toEqual(committed); expect(await queueCount(fixture.dlqUrl)).toBe(0);
  }, 15_000);
  test('release waits for an already in-flight acknowledgement and does not renew a deleted receipt', async () => {
    const wallet = await open(); await send(envelope(wallet));
    let reached!: () => void; const deleting = new Promise<void>((resolve) => { reached = resolve; });
    let confirm!: () => void; const confirmation = new Promise<void>((resolve) => { confirm = resolve; });
    let visibilityChanges = 0;
    fixture.sqs.middlewareStack.add((next, context) => async (args) => {
      if (context.commandName === 'ChangeMessageVisibilityCommand') visibilityChanges++;
      const result = await next(args);
      if (context.commandName === 'DeleteMessageCommand') { reached(); await confirmation; }
      return result;
    }, { step: 'initialize', name: 'delayDeleteConfirmation' });
    const consumer = makeConsumer(); const work = consumer.pollOnce();
    try {
      await deleting; const before = await snapshot(wallet.id);
      const releasing = consumer.releaseInFlight(); confirm(); await releasing;
      expect(await work).toBe('acknowledged'); expect(visibilityChanges).toBe(0);
      expect(await queueCount(fixture.inputUrl)).toBe(0); expect(await queueCount(fixture.dlqUrl)).toBe(0);
      expect(await snapshot(wallet.id)).toEqual(before);
    } finally { confirm(); await work; }
  });
  test.each(['before', 'after'])('DLQ transfer failure %s broker confirmation does not acknowledge source prematurely', async (phase) => {
    const wallet = await open(); await send('invalid-json'); let fail = true; let deletes = 0;
    fixture.sqs.middlewareStack.add((next, context) => async (args) => {
      if (context.commandName === 'DeleteMessageCommand') deletes++;
      const command = args.input as { QueueUrl?: string };
      if (context.commandName === 'SendMessageCommand' && command.QueueUrl === fixture.dlqUrl && fail) {
        fail = false; if (phase === 'after') await next(args); throw new Error('Injected lost DLQ confirmation');
      }
      return next(args);
    }, { step: 'initialize', name: 'lostDlqConfirmation' });
    await expect(makeConsumer().pollOnce()).rejects.toThrow('Injected lost DLQ confirmation');
    expect(deletes).toBe(0); expect(await queueCount(fixture.inputUrl)).toBe(1);
    expect(await poll()).toBe('dlq'); expect(await queueCount(fixture.inputUrl)).toBe(0);
    expect(await queueCount(fixture.dlqUrl)).toBe(1); // Stable broker ID deduplicates the uncertain transfer.
    expect(await snapshot(wallet.id)).toMatchObject({ balance: '100.00', transactions: '1', ledger: '1', inbox: [] });
  }, 15_000);
  test('one consumer rejects overlapping polls without taking a second receipt', async () => {
    const wallet = await open(); await send(envelope(wallet));
    let committed!: () => void; const reached = new Promise<void>((resolve) => { committed = resolve; });
    let finish!: () => void; const release = new Promise<void>((resolve) => { finish = resolve; });
    let receives = 0;
    fixture.sqs.middlewareStack.add((next, context) => async (args) => {
      if (context.commandName === 'ReceiveMessageCommand') receives++;
      return next(args);
    }, { step: 'initialize', name: 'countReceives' });
    const consumer = makeConsumer({ execute: async (...args: Parameters<ProcessWager['execute']>) => {
      const result = await processor.execute(...args); committed(); await release; return result;
    } });
    const active = consumer.pollOnce();
    try {
      await reached; await send(envelope(wallet));
      await expect(consumer.pollOnce()).rejects.toThrow('Only one poll'); expect(receives).toBe(1);
    } finally { finish(); await active; }
    expect(await poll(consumer)).toBe('acknowledged');
    expect(await snapshot(wallet.id)).toMatchObject({ balance: '60.00', transactions: '3', ledger: '3' });
  });
});
