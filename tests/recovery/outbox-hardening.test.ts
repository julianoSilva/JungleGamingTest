import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { MikroORM } from '@mikro-orm/postgresql';
import { createRecoveryFixture } from './recovery-fixture';
import { createOrm } from '../../src/shared/infrastructure/persistence/orm';
import { WalletService } from '../../src/modules/wallets/application/wallet-service';
import { PostgresWalletStore } from '../../src/modules/wallets/infrastructure/postgres-wallet-store';
import { ProcessWager } from '../../src/modules/wagering/application/process-wager';
import { PostgresWagerProcessingStore } from '../../src/modules/wagering/infrastructure/postgres-wager-processing-store';
import { OutboxPublisher } from '../../src/modules/wagering/infrastructure/outbox-publisher';

function gate() {
  let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Checkpoint timeout')), 5000); })]); }
  finally { clearTimeout(timer); }
}
describe.skipIf(!process.env.TEST_DATABASE_URL || !process.env.TEST_SQS_ENDPOINT)('Outbox failure boundaries', () => {
  let fixture: Awaited<ReturnType<typeof createRecoveryFixture>>; let orm: MikroORM; let other: MikroORM;
  let eventId: string; let wallet: Awaited<ReturnType<WalletService['create']>>;
  const clients: SQSClient[] = [];
  beforeEach(async () => {
    fixture = await createRecoveryFixture(); orm = await createOrm(fixture.url); other = await createOrm(fixture.url);
    wallet = await new WalletService(new PostgresWalletStore(orm)).create(crypto.randomUUID(), { amount: '100', currency: 'BRL' });
    eventId = (await fixture.client.query('SELECT id FROM wagering.outbox_messages ORDER BY occurred_at,id LIMIT 1')).rows[0].id;
    // Keep one opening event eligible, so every failure assertion identifies one exact row.
    await fixture.client.query('UPDATE wagering.outbox_messages SET published_at=clock_timestamp() WHERE id<>$1', [eventId]);
  }, 30_000);
  afterEach(async () => {
    for (const client of clients.splice(0)) client.destroy();
    try { await Promise.all([orm?.close(true), other?.close(true)]); } finally { await fixture?.dispose(); }
  });
  function client() {
    const sqs = new SQSClient({ endpoint: fixture.endpoint, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      maxAttempts: 1, requestHandler: { connectionTimeout: 2000, requestTimeout: 5000 } }); clients.push(sqs); return sqs;
  }
  const publisher = (sqs = fixture.sqs, database = orm) => new OutboxPublisher(database, sqs, fixture.eventsUrl);
  async function row() { return (await fixture.client.query('SELECT * FROM wagering.outbox_messages WHERE id=$1', [eventId])).rows[0]; }
  async function expire() { await fixture.client.query("UPDATE wagering.outbox_messages SET next_attempt_at=NULL,leased_until=clock_timestamp()-interval '1 second' WHERE id=$1 AND lease_token IS NOT NULL", [eventId]); }
  async function receive(count: number) {
    const bodies: unknown[] = [];
    for (let i = 0; i < 5 && bodies.length < count; i++) {
      const batch = await fixture.sqs.send(new ReceiveMessageCommand({ QueueUrl: fixture.eventsUrl, WaitTimeSeconds: 1, MaxNumberOfMessages: 10 }));
      for (const message of batch.Messages ?? []) {
        bodies.push(JSON.parse(message.Body!));
        await fixture.sqs.send(new DeleteMessageCommand({ QueueUrl: fixture.eventsUrl, ReceiptHandle: message.ReceiptHandle! }));
      }
    }
    expect(bodies).toHaveLength(count); return bodies;
  }
  test('future schedules and active leases are untouched until they become eligible', async () => {
    await fixture.client.query("UPDATE wagering.outbox_messages SET next_attempt_at=clock_timestamp()+interval '1 hour' WHERE id=$1", [eventId]);
    const scheduled = await row(); expect(await publisher().pollOnce()).toBe('idle'); expect(await row()).toEqual(scheduled);
    await fixture.client.query("UPDATE wagering.outbox_messages SET next_attempt_at=NULL,lease_token=$2,leased_until=clock_timestamp()+interval '1 hour' WHERE id=$1", [eventId, crypto.randomUUID()]);
    const leased = await row(); expect(await publisher().pollOnce()).toBe('idle'); expect(await row()).toEqual(leased);
    await expire(); expect(await publisher(fixture.sqs, other).pollOnce()).toBe('published');
    expect((await receive(1))[0]).toEqual(scheduled.payload);
  });
  test('uncommitted events remain invisible to publishers', async () => {
    const original = await row(); await fixture.client.query('UPDATE wagering.outbox_messages SET published_at=clock_timestamp() WHERE id=$1', [eventId]);
    const id = crypto.randomUUID(); await fixture.client.query('BEGIN');
    try {
      await fixture.client.query(`INSERT INTO wagering.outbox_messages(id,aggregate_id,event_type,payload,occurred_at)
        VALUES($1,$2,$3,$4,clock_timestamp())`, [id, original.aggregate_id, original.event_type, { ...original.payload, eventId: id }]);
      expect(await publisher().pollOnce()).toBe('idle');
    } finally { await fixture.client.query('ROLLBACK'); }
    expect(await publisher().pollOnce()).toBe('idle');
  });
  test('a locked outbox row is skipped while another aggregate makes progress', async () => {
    await new WalletService(new PostgresWalletStore(orm)).create(crypto.randomUUID(), { amount: '1', currency: 'BRL' });
    await fixture.client.query('BEGIN');
    try {
      await fixture.client.query('SELECT id FROM wagering.outbox_messages WHERE id=$1 FOR UPDATE', [eventId]);
      expect(await within(publisher().pollOnce())).toBe('published');
      expect((await row()).lease_token).toBeNull(); expect((await row()).published_at).toBeNull();
    } finally { await fixture.client.query('ROLLBACK'); }
  });
  test('broker I/O holds neither a financial transaction nor the claimed row lock', async () => {
    const reached = gate(); const release = gate(); const delayed = client();
    delayed.middlewareStack.add(next => async args => { reached.resolve(); await release.promise; return next(args); }, { step: 'initialize', name: 'holdSend' });
    const running = publisher(delayed).pollOnce();
    try {
      await within(reached.promise); expect((await row()).published_at).toBeNull();
      await fixture.client.query('BEGIN');
      try { await fixture.client.query("SET LOCAL lock_timeout='500ms'"); await fixture.client.query('SELECT id FROM wagering.outbox_messages WHERE id=$1 FOR UPDATE NOWAIT', [eventId]); }
      finally { await fixture.client.query('ROLLBACK'); }
      const processor = new ProcessWager(new PostgresWagerProcessingStore(other));
      const result = await within(processor.execute({ providerId: 'outbox', externalTransactionId: crypto.randomUUID(), walletId: wallet.id,
        playerId: wallet.playerId, roundId: 'r', gameId: 'g', kind: 'BET', money: { amount: '20', currency: 'BRL' } }, crypto.randomUUID(), { correlationId: wallet.id }));
      expect(result.balance.amount).toBe('80.00');
    } finally { release.resolve(); await running; }
  });
  test('extended outages cap retry delay without discarding the event', async () => {
    const failing = client(); failing.middlewareStack.add(() => async () => { throw new Error('offline'); }, { step: 'initialize', name: 'offline' });
    for (const attempts of [0, 1, 8, 9, 100]) {
      await fixture.client.query('UPDATE wagering.outbox_messages SET attempts=$2,next_attempt_at=NULL WHERE id=$1', [eventId, attempts]);
      const before = (await fixture.client.query('SELECT clock_timestamp() AS now')).rows[0].now as Date;
      expect(await publisher(failing).pollOnce()).toBe('retry'); const saved = await row();
      const after = (await fixture.client.query('SELECT clock_timestamp() AS now')).rows[0].now as Date;
      const delay = Math.min(300_000, 1000 * 2 ** Math.min(attempts, 9));
      expect(saved.attempts).toBe(attempts + 1); expect(saved.published_at).toBeNull(); expect(saved.lease_token).toBeNull();
      expect(saved.next_attempt_at.getTime()).toBeGreaterThanOrEqual(before.getTime() + delay - 1);
      expect(saved.next_attempt_at.getTime()).toBeLessThanOrEqual(after.getTime() + delay + 1);
    }
  });
  test('confirmation database failure causes safe republication with one downstream effect', async () => {
    const original = await row(); const transport = client();
    // Bypass FIFO's five-minute suppression to model redelivery beyond its window.
    // Only broker deduplication metadata changes; the application envelope stays exact.
    transport.middlewareStack.add(next => async args => {
      (args.input as { MessageDeduplicationId: string }).MessageDeduplicationId = crypto.randomUUID(); return next(args);
    }, { step: 'initialize', name: 'outsideDedupWindow' });
    await fixture.client.query(`CREATE FUNCTION wagering.fail_publish_confirmation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.published_at IS NOT NULL THEN RAISE EXCEPTION 'confirmation write failed'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER fail_publish_confirmation BEFORE UPDATE ON wagering.outbox_messages FOR EACH ROW EXECUTE FUNCTION wagering.fail_publish_confirmation()`);
    try { expect(await publisher(transport).pollOnce()).toBe('retry'); }
    finally { await fixture.client.query('DROP TRIGGER fail_publish_confirmation ON wagering.outbox_messages; DROP FUNCTION wagering.fail_publish_confirmation()'); }
    const failed = await row(); expect(failed.attempts).toBe(1); expect(failed.published_at).toBeNull();
    await fixture.client.query('UPDATE wagering.outbox_messages SET next_attempt_at=NULL WHERE id=$1', [eventId]);
    expect(await publisher(transport, other).pollOnce()).toBe('published');
    const deliveries = await receive(2); expect(deliveries).toEqual([original.payload, original.payload]);
    // A minimal example of the downstream inbox contract, persisted in this disposable DB.
    await fixture.client.query('CREATE TABLE wagering.test_event_effects(event_id uuid PRIMARY KEY, payload jsonb NOT NULL)');
    let effects = 0;
    for (const delivery of deliveries) {
      const event = delivery as { eventId: string };
      const applied = await fixture.client.query('INSERT INTO wagering.test_event_effects VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING event_id', [event.eventId, delivery]);
      effects += applied.rowCount!;
    }
    expect(effects).toBe(1); expect((await row()).payload).toEqual(original.payload);
  });
  test('failure to record both confirmation and retry leaves an expiring recoverable lease', async () => {
    await fixture.client.query(`CREATE FUNCTION wagering.fail_publish_updates() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF OLD.lease_token IS NOT NULL AND NEW.lease_token IS NULL THEN RAISE EXCEPTION 'database unavailable'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER fail_publish_updates BEFORE UPDATE ON wagering.outbox_messages FOR EACH ROW EXECUTE FUNCTION wagering.fail_publish_updates()`);
    try { await expect(publisher().pollOnce()).rejects.toThrow(); }
    finally { await fixture.client.query('DROP TRIGGER fail_publish_updates ON wagering.outbox_messages; DROP FUNCTION wagering.fail_publish_updates()'); }
    const abandoned = await row(); expect(abandoned.published_at).toBeNull(); expect(abandoned.lease_token).not.toBeNull(); expect(abandoned.attempts).toBe(0);
    expect(await publisher(fixture.sqs, other).pollOnce()).toBe('idle');
    await expire(); expect(await publisher(fixture.sqs, other).pollOnce()).toBe('published');
    expect((await row()).payload).toEqual(abandoned.payload);
  });
  for (const fails of [false, true]) test(`stale ${fails ? 'failure' : 'success'} cannot clear a newer active lease`, async () => {
    const reachedOld = gate(); const releaseOld = gate(); const reachedNew = gate(); const releaseNew = gate();
    const oldClient = client(); const newClient = client();
    oldClient.middlewareStack.add(next => async args => {
      reachedOld.resolve(); await releaseOld.promise; if (fails) throw new Error('late send failure'); return next(args);
    }, { step: 'initialize', name: 'oldSend' });
    newClient.middlewareStack.add(next => async args => { reachedNew.resolve(); await releaseNew.promise; return next(args); }, { step: 'initialize', name: 'newSend' });
    const stale = publisher(oldClient).pollOnce(); let replacement: ReturnType<OutboxPublisher['pollOnce']> | undefined;
    try {
      await within(reachedOld.promise); await expire(); replacement = publisher(newClient, other).pollOnce(); await within(reachedNew.promise);
      const active = await row(); releaseOld.resolve(); expect(await stale).toBe('superseded'); expect(await row()).toEqual(active);
      releaseNew.resolve(); expect(await replacement).toBe('published'); expect((await row()).attempts).toBe(0);
    } finally { releaseOld.resolve(); releaseNew.resolve(); await Promise.allSettled([stale, ...(replacement ? [replacement] : [])]); }
  });
});
