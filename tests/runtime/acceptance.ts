import assert from 'node:assert/strict';
import { RealIdentity } from '../auth/real-identity';
import { mkdir } from 'node:fs/promises';
import { Client } from 'pg';
import { DeleteMessageCommand, GetQueueUrlCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { IsolatedDockerProject } from '../../scripts/lib/isolated-docker-project';

type Wallet = { id: string; playerId: string };
type Wager = { providerId: string; externalTransactionId: string; walletId: string; playerId: string; roundId: string; gameId: string;
  kind: string; money: { amount: string; currency: string }; referenceExternalTransactionId?: string };
type Result = { transactionId: string; status: string; balance: { amount: string; currency: string }; idempotentReplay: boolean };
interface Control { waiting: { action: string; ip: string }[]; counts: Record<string, number>; inFlight: Record<string, number> }

export async function runRuntimeAcceptance() {
  const identity = new RealIdentity('runtime');
  const fetch = identity.fetch;
  const docker = new IsolatedDockerProject('acceptance', new URL('./compose.yaml', import.meta.url), identity.environment());
  const scenarios: { name: string; status: string; durationMs: number; evidence?: unknown }[] = [];
  const report: Record<string, unknown> = { project: docker.name, startedAt: new Date().toISOString(), scenarios };
  let created = false; let sql: Client | undefined; let sqs: SQSClient | undefined;
  let apis: string[] = []; let workers: string[] = []; let apiUrls: string[] = []; let proxyUrl = ''; let inputUrl = ''; let eventsUrl = '';
  let delivered = 0; let duplicateEvents = 0;
  const seen = new Set<string>();
  const directory = new URL('../../.runtime-acceptance/', import.meta.url);
  await mkdir(directory, { recursive: true });
  const reportFile = new URL(`${docker.name}.json`, directory);
  async function record() { await Bun.write(reportFile, JSON.stringify(report, null, 2) + '\n'); }
  async function until(check: () => Promise<boolean>, description: string, timeout = 15_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { if (await check()) return; await Bun.sleep(50); }
    throw new Error(`Runtime checkpoint timed out: ${description}`);
  }
  async function scenario(name: string, action: () => Promise<unknown>) {
    console.log(`RUN ${name}`); const start = performance.now();
    try { const evidence = await action(); scenarios.push({ name, status: 'passed', durationMs: Math.round(performance.now() - start), evidence }); console.log(`PASS ${name}`); }
    catch (error) { scenarios.push({ name, status: 'failed', durationMs: Math.round(performance.now() - start) }); throw error; }
    finally { await record(); }
  }
  async function control(settings?: Record<string, boolean>): Promise<Control> {
    const response = await fetch(`${proxyUrl}/control`, { ...(settings ? { method: 'POST', body: JSON.stringify(settings) } : {}), signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200); return response.json() as Promise<Control>;
  }
  async function open(amount = '100', index = 0): Promise<Wallet> {
    const response = await fetch(`${apiUrls[index % apiUrls.length]}/wallets`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerId: crypto.randomUUID(), initialBalance: { amount, currency: 'BRL' } }), signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 201); const wallet = await response.json() as Wallet;
    await sql!.query('INSERT INTO wagering.provider_wallet_access(provider_id,wallet_id) VALUES ($1,$2)', ['runtime', wallet.id]);
    return wallet;
  }
  function wager(wallet: Wallet, kind = 'BET', amount = '20', reference?: string): Wager {
    return { providerId: 'runtime', externalTransactionId: crypto.randomUUID(), walletId: wallet.id, playerId: wallet.playerId,
      roundId: 'runtime-round', gameId: 'runtime-game', kind, money: { amount, currency: 'BRL' }, ...(reference ? { referenceExternalTransactionId: reference } : {}) };
  }
  async function submit(body: Wager, index = 0) {
    const response = await fetch(`${apiUrls[index % apiUrls.length]}/wagering/transactions`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': body.externalTransactionId, 'X-Correlation-Id': `runtime-${body.externalTransactionId}` },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    assert.ok([200, 202, 422].includes(response.status), `Unexpected wager HTTP ${response.status}: ${await response.clone().text()}`);
    return response.json() as Promise<Result>;
  }
  async function reconcile(wallet: Wallet, expected?: string) {
    const response = await fetch(`${apiUrls[0]}/wallets/${wallet.id}/reconciliation`, { method: 'POST', signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 200); const result = await response.json() as { consistent: boolean; storedBalance: { amount: string } };
    assert.equal(result.consistent, true); if (expected) assert.equal(result.storedBalance.amount, expected); return result;
  }
  async function auditAll() {
    const invalid = await sql!.query(`SELECT id FROM wagering.wallets w WHERE balance<0 OR balance<>(SELECT COALESCE(sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END),0)
      FROM wagering.wallet_ledger_entries WHERE wallet_id=w.id)`); assert.equal(invalid.rowCount, 0);
    const ledger = await sql!.query(`SELECT t.id FROM wagering.wager_transactions t LEFT JOIN wagering.wallet_ledger_entries l ON l.transaction_id=t.id
      GROUP BY t.id HAVING count(l.id)<>CASE WHEN t.status='PROCESSED' AND t.kind<>'LOSS' THEN 1 ELSE 0 END`); assert.equal(ledger.rowCount, 0);
  }
  async function snapshot(wallet: Wallet) {
    return { wallet: (await sql!.query('SELECT balance,version FROM wagering.wallets WHERE id=$1', [wallet.id])).rows,
      transactions: (await sql!.query('SELECT id,status,result FROM wagering.wager_transactions WHERE wallet_id=$1 ORDER BY id', [wallet.id])).rows,
      ledger: (await sql!.query('SELECT * FROM wagering.wallet_ledger_entries WHERE wallet_id=$1 ORDER BY id', [wallet.id])).rows,
      outbox: (await sql!.query('SELECT id,payload FROM wagering.outbox_messages WHERE aggregate_id=$1 ORDER BY id', [wallet.id])).rows };
  }
  async function send(body: Wager) {
    const messageId = crypto.randomUUID();
    await sqs!.send(new SendMessageCommand({ QueueUrl: inputUrl, MessageGroupId: body.walletId, MessageDeduplicationId: messageId,
      MessageBody: JSON.stringify({ messageId, type: 'WagerTransactionRequested', occurredAt: new Date().toISOString(), correlationId: `queue-${messageId}`,
        data: { ...body, idempotencyKey: body.externalTransactionId } }) })); return messageId;
  }
  async function drainEvents(timeout = 20_000) {
    await until(async () => (await sql!.query('SELECT count(*) FROM wagering.outbox_messages WHERE published_at IS NULL')).rows[0].count === '0', 'outbox drain', timeout);
    const rows = (await sql!.query('SELECT id,payload FROM wagering.outbox_messages')).rows;
    const expected = new Map(rows.map(row => [row.id as string, row.payload]));
    await until(async () => {
      const batch = await sqs!.send(new ReceiveMessageCommand({ QueueUrl: eventsUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 1, VisibilityTimeout: 5 }));
      for (const message of batch.Messages ?? []) {
        const payload = JSON.parse(message.Body!); assert.deepEqual(payload, expected.get(payload.eventId), 'Published envelope differs from committed payload');
        delivered++; if (seen.has(payload.eventId)) duplicateEvents++; seen.add(payload.eventId);
        await sql!.query('INSERT INTO acceptance_event_inbox(event_id,payload) VALUES($1,$2) ON CONFLICT DO NOTHING', [payload.eventId, payload]);
        await sqs!.send(new DeleteMessageCommand({ QueueUrl: eventsUrl, ReceiptHandle: message.ReceiptHandle! }));
      }
      return [...expected.keys()].every(id => seen.has(id));
    }, 'receive committed integration events', 30_000);
    assert.equal((await sql!.query('SELECT count(*) FROM acceptance_event_inbox')).rows[0].count, String(expected.size));
  }
  async function readyWorker(id: string) {
    await until(async () => { try { return (await fetch(`${await docker.endpoint(id, 3001)}/metrics`, { signal: AbortSignal.timeout(1500) })).status === 200; } catch { return false; } }, 'worker metrics listener', 15_000);
  }
  async function logs(id: string, since?: string) {
    const raw = await docker.command(['logs', ...(since ? ['--since', since] : []), id]);
    return raw.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line) as Record<string, unknown>);
  }
  async function stopWorkers() {
    const running = [];
    for (const id of workers) if ((await docker.inspect(id)).State.Running) running.push(id);
    const start = performance.now();
    if (running.length) await docker.command(['stop', '--time', '40', ...running], 50_000);
    const stopDurationMs = Math.round(performance.now() - start);
    assert.ok(stopDurationMs < 40_000, 'Worker stop exceeded configured grace');
    // Drain already-forwarded broker long polls before a fresh controlled delivery.
    // A dead caller can otherwise receive a broker-side response that temporarily hides it.
    await until(async () => ((await control()).inFlight.ReceiveMessage ?? 0) === 0, 'old proxy long polls drain', 25_000);
    // LocalStack can retain a cancelled server-side long poll after the caller
    // and proxy have disconnected. Let its 20-second wait expire before sending.
    if (running.length) await Bun.sleep(21_000);
    return stopDurationMs;
  }
  try {
    report.docker = await docker.command(['version', '--format', '{{.Server.Version}}']);
    report.compose = await docker.command(['compose', 'version', '--short']);
    const existing = JSON.parse(await docker.command(['compose', 'ls', '--all', '--format', 'json'])) as { Name: string }[];
    assert.ok(!existing.some(project => project.Name === docker.name), 'Generated project already exists');
    created = true; console.log(`Starting isolated Docker project ${docker.name}`); await record();
    await identity.initialize(docker);
    report.authentication = identity.summary();
    await docker.compose(['up', '-d', '--build', '--wait', '--wait-timeout', '180', '--scale', 'api=3', '--scale', 'worker=3'], 360_000);
    apis = await docker.ids('api'); workers = await docker.ids('worker'); assert.equal(apis.length, 3); assert.equal(workers.length, 3);
    apiUrls = await Promise.all(apis.map(id => docker.endpoint(id, 3000)));
    proxyUrl = await docker.endpoint((await docker.ids('sqs-proxy'))[0]!, 4570);
    const postgres = await docker.endpoint((await docker.ids('postgres'))[0]!, 5432);
    sql = new Client({ connectionString: `postgresql://wagering:wagering@127.0.0.1:${new URL(postgres).port}/wagering`, connectionTimeoutMillis: 3000 }); await sql.connect();
    sqs = new SQSClient({ endpoint: await docker.endpoint((await docker.ids('localstack'))[0]!, 4566), region: 'us-east-1',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, maxAttempts: 1, requestHandler: { requestTimeout: 5000, throwOnRequestTimeout: true } });
    inputUrl = (await sqs.send(new GetQueueUrlCommand({ QueueName: 'wager-transactions.fifo' }))).QueueUrl!;
    eventsUrl = (await sqs.send(new GetQueueUrlCommand({ QueueName: 'wager-events.fifo' }))).QueueUrl!;
    await sql.query('CREATE TABLE acceptance_event_inbox(event_id uuid PRIMARY KEY,payload jsonb NOT NULL)');
    for (const url of apiUrls) await until(async () => { try { return (await fetch(`${url}/health/ready`)).status === 200; } catch { return false; } }, 'API readiness');
    report.bun = await docker.command(['exec', apis[0]!, 'bun', '--version']); report.postgres = (await sql.query('SHOW server_version')).rows[0].server_version;
    const brokerHealth = await fetch(`${await docker.endpoint((await docker.ids('localstack'))[0]!, 4566)}/_localstack/health`, { signal: AbortSignal.timeout(3000) });
    assert.equal(brokerHealth.status, 200);
    report.localstack = ((await brokerHealth.json()) as { version: string }).version;
    report.instances = await Promise.all([...apis, ...workers].map(async id => { const item = await docker.inspect(id); return { id, pid: item.State.Pid, command: item.Config.Cmd }; }));
    assert.equal(new Set((report.instances as { pid: number }[]).map(item => item.pid)).size, 6);
    for (const id of apis) assert.deepEqual((await docker.inspect(id)).Config.Cmd, ['bun', 'src/main.ts']);
    for (const id of workers) assert.deepEqual((await docker.inspect(id)).Config.Cmd, ['bun', 'src/worker.ts']);

    let replayWallet!: Wallet; let replayWager!: Wager; let saved!: Result;
    await scenario('three APIs handle 50 identical bets with one debit and saved replay', async () => {
      replayWallet = await open(); replayWager = wager(replayWallet);
      const results = await Promise.all(Array.from({ length: 50 }, (_, index) => submit(replayWager, index)));
      assert.equal(results.filter(result => !result.idempotentReplay).length, 1); assert.equal(new Set(results.map(result => result.transactionId)).size, 1);
      saved = results[0]!; assert.equal(saved.balance.amount, '80.00'); await reconcile(replayWallet, '80.00'); await auditAll();
      return { requests: 50, replayCount: 49, apiInstances: 3, transactionId: saved.transactionId };
    });
    await scenario('real Keycloak caller permissions and provider isolation hold across all API containers', async () => {
      const before = (await sql!.query('SELECT id,balance,version FROM wagering.wallets ORDER BY id')).rows;
      const counts = async () => (await sql!.query(`SELECT (SELECT count(*) FROM wagering.wager_transactions) AS transactions,
        (SELECT count(*) FROM wagering.wallet_ledger_entries) AS ledger,(SELECT count(*) FROM wagering.inbox_messages) AS inbox,
        (SELECT count(*) FROM wagering.outbox_messages) AS outbox`)).rows;
      const oldCounts = await counts();
      const viewer = await identity.authorization('viewer'); const foreign = await identity.authorization({providerId:'provider-b'});
      await sql!.query('INSERT INTO wagering.provider_wallet_access(provider_id,wallet_id) VALUES($1,$2)',['provider-b',replayWallet.id]);
      for (const target of apiUrls) {
        assert.equal((await globalThis.fetch(`${target}/wallets/${replayWallet.id}`)).status,401);
        assert.equal((await fetch(`${target}/wallets`,{method:'POST',headers:{Authorization:viewer,'Content-Type':'application/json'},body:'{}'})).status,403);
        assert.equal((await fetch(`${target}/wallets/${replayWallet.id}`,{headers:{Authorization:foreign}})).status,200);
        assert.equal((await fetch(`${target}/wagering/transactions/${saved.transactionId}`,{headers:{Authorization:foreign}})).status,403);
        assert.equal((await fetch(`${target}/providers/runtime/wagering/transactions/${replayWager.externalTransactionId}`,{headers:{Authorization:foreign}})).status,403);
        assert.equal((await fetch(`${target}/wagering/transactions`,{method:'POST',headers:{Authorization:foreign,'Content-Type':'application/json',
          'Idempotency-Key':replayWager.externalTransactionId},body:JSON.stringify({...replayWager,providerId:'provider-b'})})).status,403);
      }
      assert.deepEqual((await sql!.query('SELECT id,balance,version FROM wagering.wallets ORDER BY id')).rows,before);
      assert.deepEqual(await counts(),oldCounts);
      return { apiInstances:apiUrls.length, realKeycloak:true, viewerFundingDenied:true, crossProviderReplayDenied:true, noDeniedFinancialEffects:true };
    });
    await scenario('competing 80 BRL bets leave 20 BRL and one debit', async () => {
      const wallet = await open(); const results = await Promise.all([submit(wager(wallet, 'BET', '80'), 0), submit(wager(wallet, 'BET', '80'), 1)]);
      assert.deepEqual(results.map(result => result.status).sort(), ['PROCESSED', 'REJECTED']); await reconcile(wallet, '20.00'); await auditAll(); return { finalBalance: '20.00' };
    });
    await scenario('independent wallets progress while another wallet is locked', async () => {
      const wallets = await Promise.all([open('100', 0), open('100', 1), open('100', 2)]);
      await sql!.query('BEGIN'); await sql!.query('SELECT id FROM wagering.wallets WHERE id=$1 FOR UPDATE', [wallets[0]!.id]);
      const blocked = submit(wager(wallets[0]!), 0);
      try {
        const free = await Promise.all([submit(wager(wallets[1]!), 1), submit(wager(wallets[2]!), 2)]); assert.ok(free.every(result => result.status === 'PROCESSED'));
        await sql!.query('SELECT pg_stat_clear_snapshot()');
        assert.ok((await sql!.query("SELECT count(*) FROM pg_stat_activity WHERE application_name='wager-processor' AND wait_event_type='Lock'")).rows[0].count !== '0');
      } finally { await sql!.query('ROLLBACK'); }
      assert.equal((await blocked).status, 'PROCESSED'); await auditAll(); return { independentWallets: 3 };
    });
    await scenario('out-of-order REFUND and ROLLBACK resume original transactions and publish events', async () => {
      for (const kind of ['REFUND', 'ROLLBACK']) {
        const wallet = await open(); const bet = wager(wallet); const reversal = wager(wallet, kind, '20', bet.externalTransactionId);
        const pending = await submit(reversal); assert.equal(pending.status, 'PENDING_REFERENCE'); await submit(bet);
        await until(async () => (await sql!.query('SELECT status FROM wagering.wager_transactions WHERE id=$1', [pending.transactionId])).rows[0].status === 'PROCESSED', `${kind} reference resolution`);
        const replay = await submit(reversal); assert.equal(replay.transactionId, pending.transactionId); assert.equal(replay.idempotentReplay, true); await reconcile(wallet, '100.00');
      }
      const wallet = await open(); const pending = await submit(wager(wallet, 'REFUND', '20', crypto.randomUUID()));
      await sql!.query("UPDATE wagering.wager_transactions SET reference_expires_at=clock_timestamp()-interval '1 second',next_attempt_at=NULL WHERE id=$1", [pending.transactionId]);
      await until(async () => (await sql!.query('SELECT failure_code FROM wagering.wager_transactions WHERE id=$1', [pending.transactionId])).rows[0].failure_code === 'REFERENCE_EXPIRED', 'reference expiry');
      await drainEvents(); await auditAll(); return { kinds: ['REFUND', 'ROLLBACK'], expiry: 'isolated retry deadline advanced in SQL' };
    });
    await scenario('at least two real publishers share committed outbox work', async () => {
      await control({ gateSend: true });
      try {
        await Promise.all(Array.from({ length: 6 }, (_, index) => open('1', index)));
        await until(async () => new Set((await control()).waiting.filter(item => item.action === 'SendMessage').map(item => item.ip)).size >= 2, 'two independent publisher requests', 4000);
      } finally { await control({ gateSend: false }); }
      await drainEvents(); await auditAll(); return { concurrentPublisherIPs: 'at least two observed at broker boundary' };
    });
    await scenario('external SIGTERM stops all three idle workers with lifecycle cleanup', async () => {
      await drainEvents(); const before = await Promise.all(workers.map(id => docker.inspect(id)));
      const oldEndpoint = await docker.endpoint(workers[0]!, 3001); const stopDurationMs = await stopWorkers();
      const evidence = [];
      for (let i = 0; i < workers.length; i++) {
        const state = await docker.inspect(workers[i]!); assert.equal(state.State.Running, false); assert.notEqual(state.State.ExitCode, 137);
        const records = await logs(workers[i]!, before[i]!.State.StartedAt);
        assert.ok(records.some(record => record.event === 'worker_shutdown' && record.phase === 'begin'));
        assert.ok(records.some(record => record.event === 'worker_shutdown' && record.phase === 'end'));
        evidence.push({ id: workers[i], exitCode: state.State.ExitCode });
      }
      await assert.rejects(fetch(`${oldEndpoint}/metrics`, { signal: AbortSignal.timeout(1000) })); return { stopDurationMs, workers: evidence };
    });
    await scenario('kill after commit before ACK redelivers original message and replays once', async () => {
      const wallet = await open(); await control({ gateAck: true, gateSend: true }); await docker.command(['start', workers[0]!]); await readyWorker(workers[0]!);
      const body = wager(wallet); const messageId = await send(body);
      await until(async () => (await control()).waiting.some(item => item.action === 'DeleteMessage'), 'ACK held after commit', 25_000);
      await until(async () => (await control()).waiting.some(item => item.action === 'SendMessage'), 'same worker holds an outbox claim before crash', 4000);
      const claims = (await sql!.query('SELECT id,leased_until::text FROM wagering.outbox_messages WHERE published_at IS NULL AND lease_token IS NOT NULL')).rows;
      assert.ok(claims.length > 0);
      const before = await snapshot(wallet); const inbox = (await sql!.query('SELECT processed_at::text AS stamp FROM wagering.inbox_messages WHERE message_id=$1', [messageId])).rows[0]; assert.ok(inbox?.stamp);
      await docker.command(['kill', '--signal', 'KILL', workers[0]!]);
      await until(async () => (await control()).waiting.every(item => !['DeleteMessage', 'SendMessage'].includes(item.action)), 'dead worker transport requests aborted', 5000);
      await control({ gateAck: false, gateSend: false });
      await docker.command(['start', workers[1]!]); await readyWorker(workers[1]!);
      await until(async () => (await logs(workers[1]!)).some(record => record.event === 'sqs_acknowledged' && record.messageId === messageId && record.idempotentReplay === true), 'natural original-message redelivery', 40_000);
      assert.deepEqual(await snapshot(wallet), before); assert.equal((await sql!.query('SELECT processed_at::text AS stamp FROM wagering.inbox_messages WHERE message_id=$1', [messageId])).rows[0].stamp, inbox.stamp);
      // One production worker owns both consumer and publisher loops. Its death
      // also abandons a 60-second claim; a 20-second drain cannot prove recovery.
      await reconcile(wallet, '80.00'); await drainEvents(75_000); await auditAll();
      return { messageId, originalInboxTimestampPreserved: true, visibility: 'natural 30-second expiry',
        abandonedOutboxClaims: claims, leaseRecovery: 'natural 60-second expiry, no timestamp edits' };
    });
    await scenario('publisher death after broker send recovers expired lease with stable duplicate event ID', async () => {
      await drainEvents(); await stopWorkers(); await control({ gateSendAfter: true, bypassDedup: true });
      const wallet = await open('1'); await docker.command(['start', workers[0]!]); await readyWorker(workers[0]!);
      await until(async () => (await control()).waiting.some(item => item.action === 'SendMessageAfter'), 'broker send confirmed only at proxy', 4000);
      const claim = (await sql!.query('SELECT id,payload FROM wagering.outbox_messages WHERE aggregate_id=$1 AND lease_token IS NOT NULL AND published_at IS NULL', [wallet.id])).rows[0]; assert.ok(claim);
      await docker.command(['kill', '--signal', 'KILL', workers[0]!]); await control({ gateSendAfter: false });
      await sql!.query("UPDATE wagering.outbox_messages SET leased_until=clock_timestamp()-interval '1 second' WHERE id=$1", [claim.id]);
      await docker.command(['start', workers[2]!]); await readyWorker(workers[2]!); const beforeDuplicates = duplicateEvents;
      await drainEvents(); await control({ bypassDedup: false }); assert.ok(duplicateEvents > beforeDuplicates);
      assert.deepEqual((await sql!.query('SELECT payload FROM wagering.outbox_messages WHERE id=$1', [claim.id])).rows[0].payload, claim.payload);
      await auditAll(); return { eventId: claim.id, duplicateDeliveries: duplicateEvents - beforeDuplicates,
        lease: 'isolated lease timestamp expired in SQL', brokerDedup: 'transport-only dedup ID randomized to model expiry window', downstreamEffect: 'one persisted event inbox row' };
    });
    await scenario('external SIGTERM drains an observed in-flight financial transaction', async () => {
      await stopWorkers(); const wallet = await open(); await docker.command(['start', workers[0]!]); await readyWorker(workers[0]!);
      const instance = await docker.inspect(workers[0]!);
      await sql!.query('BEGIN'); await sql!.query('SELECT id FROM wagering.wallets WHERE id=$1 FOR UPDATE', [wallet.id]);
      const body = wager(wallet); const messageId = await send(body); let stopping: Promise<string> | undefined;
      try {
        await until(async () => { await sql!.query('SELECT pg_stat_clear_snapshot()'); return (await sql!.query("SELECT count(*) FROM pg_stat_activity WHERE application_name='wager-processor' AND wait_event_type='Lock'")).rows[0].count !== '0'; }, 'in-flight wallet lock');
        stopping = docker.command(['stop', '--time', '40', workers[0]!], 45_000);
        await until(async () => (await logs(workers[0]!, instance.State.StartedAt)).some(record => record.event === 'worker_shutdown' && record.phase === 'begin'), 'SIGTERM shutdown hook', 4000);
      } finally { await sql!.query('ROLLBACK'); }
      await stopping; const state = await docker.inspect(workers[0]!); assert.notEqual(state.State.ExitCode, 137); assert.equal(state.State.Running, false);
      assert.ok((await sql!.query('SELECT processed_at FROM wagering.inbox_messages WHERE message_id=$1', [messageId])).rows[0]?.processed_at);
      await reconcile(wallet, '80.00'); await auditAll(); return { container: workers[0], exitCode: state.State.ExitCode, completedDelivery: messageId };
    });
    await scenario('restart APIs and workers preserves historical replay and final ledger/event consistency', async () => {
      await submit(wager(replayWallet, 'WIN', '5')); const before = await snapshot(replayWallet);
      await docker.command(['restart', '--time', '40', ...apis], 60_000);
      apiUrls = await Promise.all(apis.map(id => docker.endpoint(id, 3000)));
      for (const url of apiUrls) await until(async () => { try { return (await fetch(`${url}/health/ready`)).status === 200; } catch { return false; } }, 'restarted API readiness');
      await docker.command(['start', ...workers]); for (const id of workers) await readyWorker(id);
      for (let index = 0; index < 3; index++) assert.deepEqual(await submit(replayWager, index), { ...saved, idempotentReplay: true });
      assert.deepEqual(await snapshot(replayWallet), before); await reconcile(replayWallet, '85.00');
      await submit(wager(await open(), 'LOSS', '0')); await drainEvents(); await auditAll();
      const types = (await sql!.query('SELECT DISTINCT event_type FROM wagering.outbox_messages')).rows.map(row => row.event_type).sort();
      assert.deepEqual(types, ['WagerTransactionPendingReference', 'WagerTransactionProcessed', 'WagerTransactionRejected', 'WalletBalanceChanged']);
      return { historicalBalance: '80.00', currentBalance: '85.00', eventTypes: types, delivered, duplicateEvents, logicalEventEffects: seen.size };
    });
    report.status = 'passed'; console.log(`Runtime acceptance passed: ${scenarios.length} scenarios.`);
  } catch (error) {
    try { if (proxyUrl) report.transport = await control(); } catch { /* Keep the primary error. */ }
    try { if (sql) report.pendingOutbox = (await sql.query('SELECT id,attempts,leased_until,next_attempt_at FROM wagering.outbox_messages WHERE published_at IS NULL ORDER BY id')).rows; } catch { /* Keep the primary error. */ }
    report.status = 'failed'; report.error = error instanceof Error ? error.message : 'Unknown failure'; throw error;
  } finally {
    report.authentication = identity.summary();
    if (created) {
      try { await Bun.write(new URL(`${docker.name}.log`, directory), await docker.compose(['logs', '--no-color', '--no-log-prefix'])); } catch { /* Preserve the primary error. */ }
    }
    try { sqs?.destroy(); await sql?.end(); }
    finally {
      try { if (created) { await docker.cleanup(); report.cleanedUp = true; } }
      finally { report.finishedAt = new Date().toISOString(); await record(); console.log(`Evidence: ${reportFile.pathname}`); }
    }
  }
}
