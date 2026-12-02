import assert from 'node:assert/strict';
import { StressContext, until, type Wager } from './context';

async function expire(c: StressContext, ids: string[], reason: string) {
  await c.sql.query("UPDATE wagering.wager_transactions SET reference_expires_at=clock_timestamp()-interval '1 second',next_attempt_at=NULL WHERE id=ANY($1::uuid[])", [ids]);
  c.clockAdjustments.push(`${reason}: ${ids.length} reference deadlines advanced in isolated database`);
}
async function locked(c: StressContext) {
  await c.sql.query('SELECT pg_stat_clear_snapshot()');
  return (await c.sql.query("SELECT count(*) FROM pg_stat_activity WHERE application_name='wager-processor' AND wait_event_type='Lock'")).rows[0]!.count !== '0';
}
async function killHeld(c: StressContext, id: string) {
  await c.docker.command(['kill', '--signal', 'KILL', id]);
  await until(async () => (await c.control()).waiting.length === 0, 'killed transport requests aborted', 5000);
}
export const recovery: Record<number, (ctx: StressContext) => Promise<unknown>> = {
  19: async c => {
    await c.work(Math.min(c.batch, 20), async i => {
      const wallet = await c.open(); const bet = c.wager(wallet, 'BET', '10.00'); const body = c.wager(wallet, i % 2 ? 'ROLLBACK' : 'REFUND', '10.00', bet.externalTransactionId);
      const pending = await c.submit(body); assert.equal(pending.status, 'PENDING_REFERENCE'); await c.submit(bet);
      const resolved = await c.terminal(body); assert.equal(resolved.transactionId, pending.transactionId); await c.reconcile(wallet, '100.00');
    }); return { outOfOrderOperations: Math.min(c.batch, 20), originalIdentityPreserved: true };
  },
  20: async c => {
    const missing: { body: Wager; id: string }[] = [];
    await c.work(Math.min(c.batch, 10), async () => {
      const wallet = await c.open(); const body = c.wager(wallet, 'REFUND', '1.00', c.id('missing')); const result = await c.submit(body); missing.push({ body, id: result.transactionId });
    });
    await recovery[19]!(c);
    const rows = (await c.sql.query('SELECT id,status,reference_attempts,next_attempt_at,reference_expires_at FROM wagering.wager_transactions WHERE id=ANY($1::uuid[])', [missing.map(x => x.id)])).rows;
    assert.ok(rows.every(row => row.status === 'PENDING_REFERENCE' && row.reference_expires_at));
    await expire(c, missing.map(x => x.id), 'ST-20 fixture cleanup'); for (const item of missing) await c.terminal(item.body, 'REJECTED');
    return { missingReferences: missing.length, availableWorkCompletedIndependently: true, scheduleRows: rows };
  },
  21: async c => {
    const pending = await c.work(Math.min(c.batch, 20), async () => {
      const wallet = await c.open(); const body = c.wager(wallet, 'REFUND', '1.00', c.id('never-arrives')); return { wallet, body, result: await c.submit(body) };
    });
    await expire(c, pending.map(x => x.result.transactionId), 'ST-21 24-hour TTL');
    for (const item of pending) { const result = await c.terminal(item.body, 'REJECTED'); assert.equal(result.failureCode, 'REFERENCE_EXPIRED'); assert.equal(result.transactionId, item.result.transactionId); await c.reconcile(item.wallet, '100.00');
      const events = (await c.sql.query("SELECT event_type FROM wagering.outbox_messages WHERE payload->'data'->>'transactionId'=$1 ORDER BY event_type", [result.transactionId])).rows;
      assert.deepEqual(events.map(x => x.event_type), ['WagerTransactionPendingReference', 'WagerTransactionRejected']); }
    return { expiredReferences: pending.length, expiryMode: 'Explicit isolated SQL deadline advancement; retry worker is production code' };
  },
  22: async c => {
    const wallet = await c.open(); const bet = c.wager(wallet, 'BET', '20.00'); const sharedId = crypto.randomUUID(); const ids = new Set<string>();
    await c.work(c.batch, async i => { const id = i % 2 ? sharedId : crypto.randomUUID(); ids.add(id); await c.send(bet, id, c.id('unordered-group')); });
    const win = c.wager(wallet, 'WIN', '1.00'); const laterBet = c.wager(wallet, 'BET', '1.00');
    await Promise.all([c.send(laterBet), c.send(win)]);
    await until(async () => (await c.sql.query('SELECT count(*) FROM wagering.inbox_messages WHERE message_id=ANY($1::text[]) AND processed_at IS NOT NULL', [[...ids]])).rows[0]!.count === String(ids.size), 'duplicate inbox identities');
    await c.transaction(win); await c.transaction(laterBet); await c.reconcile(wallet, '80.00'); assert.equal(await c.count('wallet_ledger_entries', wallet), 4);
    return { brokerDeliveries: c.batch + 2, distinctDuplicateInboxIdentities: ids.size, financialEffects: 3 };
  },
  23: async c => {
    const count = Math.min(c.batch, 50); const malformed: string[] = []; const valid: Wager[] = [];
    await c.work(count, async () => {
      const raw = `{invalid-${c.id()}`; malformed.push(raw); await c.sendRaw(c.input, raw, c.id('bad-group'));
      const body = c.wager(await c.open()); valid.push(body); await c.send(body);
    });
    await c.collectDlq(malformed); for (const body of valid) assert.equal((await c.transaction(body)).status, 'PROCESSED');
    return { malformed: malformed.length, validProcessed: valid.length, invalidClassification: [...new Set(malformed.map(id => c.deadLetters.get(id)))] };
  },
  24: async c => {
    const recover = await c.open(); const exhaust = await c.open(); const first = c.wager(recover); const second = c.wager(exhaust);
    await c.sql.query('CREATE TABLE public.stress_fail_wallets(id uuid PRIMARY KEY)');
    await c.sql.query('INSERT INTO public.stress_fail_wallets VALUES($1),($2)', [recover.id, exhaust.id]);
    await c.sql.query(`CREATE FUNCTION public.stress_fail_processing() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF EXISTS(SELECT 1 FROM public.stress_fail_wallets WHERE id=NEW.wallet_id) THEN RAISE EXCEPTION 'isolated stress storage failure' USING ERRCODE='P0001'; END IF; RETURN NEW; END $$`);
    await c.sql.query('CREATE TRIGGER stress_processing_fault BEFORE INSERT ON wagering.wager_transactions FOR EACH ROW EXECUTE FUNCTION public.stress_fail_processing()');
    try {
      const retryId = await c.send(first); const exhaustedId = await c.send(second);
      await until(async () => (await c.logs()).some(record => record.event === 'retry_scheduled' && record.messageId === retryId), 'actual retry before recovery');
      assert.equal(await c.count('wager_transactions', recover), 1); await c.sql.query('DELETE FROM public.stress_fail_wallets WHERE id=$1', [recover.id]);
      assert.equal((await c.transaction(first)).status, 'PROCESSED'); await c.collectDlq([exhaustedId]);
      assert.ok(['RETRY_EXHAUSTED', 'broker_redrive'].includes(c.deadLetters.get(exhaustedId)!));
      assert.equal(await c.count('wager_transactions', exhaust), 1); assert.equal(await c.count('wallet_ledger_entries', exhaust), 1);
      assert.equal((await c.sql.query('SELECT count(*) FROM wagering.inbox_messages WHERE message_id=$1', [exhaustedId])).rows[0]!.count, '0');
      await c.reconcile(recover, '99.99'); await c.reconcile(exhaust, '100.00'); return { recoveredMessage: retryId, exhaustedMessage: exhaustedId, failedOutcomeManufactured: false };
    } finally { await c.sql.query('DROP TRIGGER stress_processing_fault ON wagering.wager_transactions'); await c.sql.query('DROP FUNCTION public.stress_fail_processing()'); await c.sql.query('DROP TABLE public.stress_fail_wallets'); }
  },
  25: async c => {
    const wallet = await c.open(); await c.drain(); await c.stopWorkers();
    await c.sql.query('BEGIN'); await c.sql.query('SELECT id FROM wagering.wallets WHERE id=$1 FOR UPDATE', [wallet.id]);
    let body = c.wager(wallet, 'BET', '20.00'); let messageId = '';
    try { await c.startWorkers([c.workers[0]!]); messageId = await c.send(body); await until(() => locked(c), 'consumer blocked before commit');
      await c.docker.command(['kill', '--signal', 'KILL', c.workers[0]!]);
      assert.equal((await c.sql.query('SELECT count(*) FROM wagering.inbox_messages WHERE message_id=$1', [messageId])).rows[0]!.count, '0');
    } finally { await c.sql.query('ROLLBACK'); }
    await c.startWorkers([c.workers[1]!]); assert.equal((await c.transaction(body)).status, 'PROCESSED'); await c.reconcile(wallet, '80.00'); await c.startWorkers();
    return { messageId, checkpoint: 'Observed wallet lock before commit', visibility: 'Natural 30 seconds' };
  },
  26: async c => {
    const wallet = await c.open(); await c.drain(); await c.stopWorkers(); await c.control({ gateAck: true, gateSend: true });
    await c.startWorkers([c.workers[0]!]); const body = c.wager(wallet, 'BET', '20.00'); const messageId = await c.send(body);
    await until(async () => { const state = await c.control(); return ['DeleteMessage', 'SendMessage'].every(action => state.waiting.some(item => item.action === action)); }, 'commit/ACK and publisher claim checkpoints', 5000);
    const before = await c.snapshot(wallet); const stamp = (await c.sql.query('SELECT processed_at::text FROM wagering.inbox_messages WHERE message_id=$1', [messageId])).rows[0]!.processed_at;
    await killHeld(c, c.workers[0]!); await c.control({ gateAck: false, gateSend: false }); await c.startWorkers([c.workers[1]!]);
    await until(async () => (await c.logs([c.workers[1]!])).some(record => record.event === 'sqs_acknowledged' && record.messageId === messageId && record.idempotentReplay === true), 'original message replay', 45_000);
    assert.deepEqual(await c.snapshot(wallet), before); assert.equal((await c.sql.query('SELECT processed_at::text FROM wagering.inbox_messages WHERE message_id=$1', [messageId])).rows[0]!.processed_at, stamp);
    await c.drain(); await c.startWorkers(); await c.reconcile(wallet, '80.00'); return { messageId, originalInboxTimestampPreserved: true, naturalVisibilityAndLeaseExpiry: true };
  },
  27: async c => {
    await c.drain(); await c.control({ gateSend: true }); let publisherIPs: string[] = [];
    try { await c.work(Math.min(c.batch, 20), () => c.open());
      await until(async () => { publisherIPs = [...new Set((await c.control()).waiting.filter(x => x.action === 'SendMessage').map(x => x.ip))]; return publisherIPs.length >= 2; }, 'two publishers observed', 4000);
    } finally { await c.control({ gateSend: false }); }
    await c.drain(); return { publisherIPs, committedEventsDelivered: c.seen.size, downstreamEffects: c.seen.size };
  },
  28: async c => {
    const evidence = [];
    for (const afterSend of [false, true]) {
      await c.drain(); await c.stopWorkers(); await c.control({ gateSend: !afterSend, gateSendAfter: afterSend, bypassDedup: afterSend });
      const wallet = await c.open('1.00'); await c.startWorkers([c.workers[0]!]);
      await until(async () => (await c.control()).waiting.some(item => item.action === (afterSend ? 'SendMessageAfter' : 'SendMessage')), 'publisher crash boundary', 4000);
      const claim = (await c.sql.query('SELECT id,payload FROM wagering.outbox_messages WHERE aggregate_id=$1 AND lease_token IS NOT NULL AND published_at IS NULL', [wallet.id])).rows[0]; assert.ok(claim);
      await killHeld(c, c.workers[0]!); await c.control({ gateSend: false, gateSendAfter: false });
      await c.sql.query("UPDATE wagering.outbox_messages SET leased_until=clock_timestamp()-interval '1 second' WHERE id=$1", [claim.id]);
      c.clockAdjustments.push(`ST-28 expired outbox lease ${claim.id} after ${afterSend ? 'broker acceptance' : 'claim before send'}`);
      const duplicates = c.duplicateEvents; await c.startWorkers([c.workers[1]!]); await c.drain();
      if (afterSend) assert.ok(c.duplicateEvents > duplicates);
      assert.deepEqual((await c.sql.query('SELECT payload FROM wagering.outbox_messages WHERE id=$1', [claim.id])).rows[0]!.payload, claim.payload);
      await c.control({ bypassDedup: false }); await c.startWorkers(); evidence.push({ afterSend, eventId: claim.id, duplicateDeliveries: c.duplicateEvents - duplicates });
    }
    return { checkpoints: evidence, leaseMode: 'Explicit SQL expiry in isolated DB; stable payload/event ID unchanged', fifoDedupMode: 'Transport ID randomized for post-send case only' };
  },
  29: async c => {
    const wallet = await c.open(); await c.drain(); const body = c.wager(wallet, 'BET', '20.00'); const postgres = (await c.docker.ids('postgres'))[0]!;
    let status = 0; let recoveryStarted = 0;
    await c.docker.command(['stop', '--time', '10', postgres], 20_000);
    try { assert.equal((await c.request('/health/live')).status, 200); assert.equal((await c.request('/health/ready')).status, 503);
      const result = await c.attempt(body); status = result.status; assert.equal(status, 503);
      assert.equal((await c.fetch(`${c.apiUrls[0]}/metrics`, { signal: AbortSignal.timeout(5000) })).status, 503);
    } finally {
      recoveryStarted = performance.now();
      await c.docker.command(['start', postgres]);
      await until(async () => { try { await c.docker.command(['exec', postgres, 'pg_isready', '-U', 'wagering', '-d', 'wagering'], 5000); return true; } catch { return false; } }, 'PostgreSQL restart');
      // Docker can reassign an ephemeral published port after stop/start.
      // Container applications still use postgres:5432; refresh the host observer.
      const endpoint = new URL(await c.docker.endpoint(postgres, 5432)); const connection = new URL(c.databaseUrl);
      connection.port = endpoint.port; c.databaseUrl = connection.toString();
      await c.connectSql(); await c.refreshApis();
    }
    assert.equal((await c.submit(body)).status, 'PROCESSED'); await c.reconcile(wallet, '80.00'); return { outageResponse: status, databaseVolumePreserved: true, originalIdentityRetried: true, recoveryMs: Math.round(performance.now() - recoveryStarted) };
  },
  30: async c => {
    await c.drain(); const wallet = await c.open(); await c.drain(); await c.control({ unavailable: true });
    const queued: Wager[] = []; let recoveryStarted = 0;
    try { assert.equal((await c.request('/health/ready')).status, 503); assert.equal((await c.request('/health/live')).status, 200);
      await c.work(c.batch, () => c.submit(c.wager(wallet, 'WIN')));
      await c.work(Math.min(10, c.batch), async () => { const body = c.wager(await c.open()); queued.push(body); await c.send(body); });
      assert.ok((await c.sql.query('SELECT count(*) FROM wagering.outbox_messages WHERE published_at IS NULL')).rows[0]!.count !== '0');
    } finally { recoveryStarted = performance.now(); await c.control({ unavailable: false }); }
    await c.refreshApis(); for (const body of queued) await c.transaction(body); await c.drain();
    await c.reconcile(wallet, `${100 + Math.floor(c.batch / 100)}.${String(c.batch % 100).padStart(2, '0')}`);
    return { committedHttpOperationsDuringOutage: c.batch, queuedDeliveriesRecovered: queued.length, recoveryMs: Math.round(performance.now() - recoveryStarted), faultScope: 'Only isolated application-to-broker proxy; broker state retained' };
  },
};
