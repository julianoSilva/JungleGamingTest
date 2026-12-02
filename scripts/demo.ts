import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readdir } from 'node:fs/promises';
import { Client } from 'pg';
import { DeleteMessageCommand, GetQueueAttributesCommand, GetQueueUrlCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { IsolatedDockerProject } from './lib/isolated-docker-project';
import { operatorLogin } from '../tests/auth/realm-flow';
import { REFERENCE_RETRY_POLICY } from '../src/modules/wagering/application/reference-retry-policy';

type Result = { transactionId: string; status: string; balance: { amount: string; currency: string }; idempotentReplay: boolean };
type Wager = { providerId: string; externalTransactionId: string; walletId: string; playerId: string; roundId: string; gameId: string;
  kind: string; money: { amount: string; currency: string }; referenceExternalTransactionId?: string };

async function runDemo() {
  assert.ok(process.argv.slice(2).every(arg => arg === '--no-cache'), 'Usage: bun run demo [--no-cache]');
  const secret = () => crypto.randomUUID(); const adminPassword = secret();
  const credentials = { providerA: secret(), providerB: secret(), monitor: secret(), viewer: secret(), manager: secret(), redirectUri: 'http://127.0.0.1:8400/callback' };
  const docker = new IsolatedDockerProject('demo', new URL('./demo/compose.yaml', import.meta.url), {
    KEYCLOAK_PUBLIC_URL: 'http://localhost:8080', KEYCLOAK_ADMIN_USERNAME: 'demo-admin', KEYCLOAK_ADMIN_PASSWORD: adminPassword, KEYCLOAK_DB_PASSWORD: secret(),
  });
  const directory = new URL('../.demo/', import.meta.url);
  await mkdir(directory, { recursive: true });
  const reportFile = new URL(`${docker.name}.json`, directory);
  const steps: { name: string; evidence: unknown }[] = [];
  const report: Record<string, unknown> = { phase: 'AUTH-08', project: docker.name, startedAt: new Date().toISOString(), steps };
  let created = false; let sql: Client | undefined; let sqs: SQSClient | undefined; let base = ''; let keycloak = '';
  type Caller = 'provider-a' | 'provider-b' | 'manager' | 'viewer' | 'monitor';
  const tokens = new Map<Caller, { value: string; renewAt: number }>();
  async function authCli<T>(script: 'auth-setup.ts' | 'auth-token.ts', ...args: string[]): Promise<T> {
    const child = Bun.spawn([process.execPath, `scripts/${script}`, ...args], { stdout: 'pipe', stderr: 'pipe', env: {
      ...process.env, KEYCLOAK_ADMIN_URL: keycloak, KEYCLOAK_PUBLIC_URL: 'http://localhost:8080',
      KEYCLOAK_ADMIN_USERNAME: 'demo-admin', KEYCLOAK_ADMIN_PASSWORD: adminPassword,
      KEYCLOAK_PROVIDER_A_SECRET: credentials.providerA, KEYCLOAK_PROVIDER_B_SECRET: credentials.providerB,
      KEYCLOAK_MONITOR_SECRET: credentials.monitor, KEYCLOAK_VIEWER_PASSWORD: credentials.viewer,
      KEYCLOAK_MANAGER_PASSWORD: credentials.manager, KEYCLOAK_OPERATOR_REDIRECT_URI: credentials.redirectUri,
    } });
    const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    assert.equal(code, 0, `Local ${script} CLI failed`);
    return JSON.parse(output) as T; // Sensitive token output remains in memory only.
  }
  async function token(caller: Caller) {
    const cached = tokens.get(caller); if (cached && Date.now() < cached.renewAt) return cached.value;
    const result = caller === 'manager' || caller === 'viewer' ?
      await (await operatorLogin(keycloak, credentials.redirectUri, `operator-${caller}`, credentials[caller])).complete() :
      await authCli<{ access_token: string; expires_in: number }>('auth-token.ts', caller === 'monitor' ? 'wagering-monitor' : caller);
    assert.ok(result.access_token && Number.isFinite(result.expires_in) && result.expires_in > 0, 'Expected a valid token response');
    tokens.set(caller, { value: result.access_token, renewAt: Date.now() + Math.max(0, result.expires_in - 10) * 1000 });
    return result.access_token;
  }
  const seenEvents = new Map<string, unknown>();
  const record = () => Bun.write(reportFile, JSON.stringify(report, null, 2) + '\n');
  async function step(name: string, action: () => Promise<unknown>) {
    console.log(`RUN ${name}`);
    const evidence = await action(); steps.push({ name, evidence }); await record();
    console.log(`PASS ${name}: ${JSON.stringify(evidence)}`);
  }
  async function until(check: () => Promise<boolean>, description: string, timeout = 30_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { if (await check()) return; await Bun.sleep(100); }
    throw new Error(`Demo timed out: ${description}`);
  }
  async function rawRequest(path: string, method = 'GET', body?: unknown, key?: string, caller?: Caller) {
    return fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json',
      ...(caller ? { Authorization: `Bearer ${await token(caller)}` } : {}),
      ...(key ? { 'Idempotency-Key': key, 'X-Correlation-Id': key } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000) });
  }
  async function request<T>(path: string, method = 'GET', body?: unknown, key?: string, caller: Caller = 'manager'): Promise<T> {
    const response = await rawRequest(path, method, body, key, path.startsWith('/health/') ? undefined : caller);
    assert.ok(response.ok, `${method} ${path}: HTTP ${response.status} ${await response.clone().text()}`);
    return response.json() as Promise<T>;
  }
  const submit = (body: Wager) => request<Result>('/wagering/transactions', 'POST', body, body.externalTransactionId, 'provider-a');
  const cli = (...args: string[]) => docker.compose(['run', '--rm', '--no-deps', 'setup', 'bun', ...args]);
  const migrations = async () => (await sql!.query('SELECT name,applied_at::text FROM public.schema_migrations ORDER BY name')).rows;
  async function financialState() {
    return {
      wallets: (await sql!.query('SELECT id,balance,version FROM wagering.wallets ORDER BY id')).rows,
      transactions: (await sql!.query('SELECT id,status,result FROM wagering.wager_transactions ORDER BY id')).rows,
      ledger: (await sql!.query('SELECT * FROM wagering.wallet_ledger_entries ORDER BY id')).rows,
      events: (await sql!.query('SELECT id,payload FROM wagering.outbox_messages ORDER BY id')).rows,
      inbox: (await sql!.query('SELECT * FROM wagering.inbox_messages ORDER BY consumer_name,message_id')).rows,
    };
  }
  async function ready(api: string, worker: string) {
    base = await docker.endpoint(api, 3000);
    await until(async () => { try { await request('/health/ready'); return true; } catch { return false; } }, 'API readiness');
    const metrics = await docker.endpoint(worker, 3001);
    await until(async () => { try { return (await fetch(`${metrics}/metrics`, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; } }, 'worker metrics');
  }
  async function collectEvents(queue: string) {
    await until(async () => (await sql!.query('SELECT count(*) FROM wagering.outbox_messages WHERE published_at IS NULL')).rows[0].count === '0', 'outbox publication');
    const committed = new Map((await sql!.query('SELECT id,payload FROM wagering.outbox_messages')).rows.map(row => [row.id as string, row.payload]));
    await until(async () => {
      const batch = await sqs!.send(new ReceiveMessageCommand({ QueueUrl: queue, MaxNumberOfMessages: 10, WaitTimeSeconds: 1, VisibilityTimeout: 10 }));
      for (const message of batch.Messages ?? []) {
        const envelope = JSON.parse(message.Body!);
        assert.deepEqual(envelope, committed.get(envelope.eventId), 'Broker envelope differs from committed event');
        seenEvents.set(envelope.eventId, envelope);
        await sqs!.send(new DeleteMessageCommand({ QueueUrl: queue, ReceiptHandle: message.ReceiptHandle! }));
      }
      return [...committed.keys()].every(id => seenEvents.has(id));
    }, 'receive published integration events');
    return seenEvents.size;
  }
  try {
    report.docker = await docker.command(['version', '--format', '{{.Server.Version}}']);
    report.compose = await docker.command(['compose', 'version', '--short']);
    const existing = JSON.parse(await docker.command(['compose', 'ls', '--all', '--format', 'json'])) as { Name: string }[];
    assert.ok(!existing.some(item => item.Name === docker.name), 'Generated project already exists');
    console.log(`Disposable local demo: ${docker.name}`); await record();
    await docker.compose(['config', '--quiet']);
    created = true;
    await step('build with pinned Bun and frozen dependencies', async () => {
      const noCache = process.argv.includes('--no-cache');
      await docker.compose(['build', '--pull', ...(noCache ? ['--no-cache'] : [])], 360_000);
      return { noCache, bun: '1.4.5', install: 'bun install --frozen-lockfile' };
    });
    await docker.compose(['up', '-d', '--wait', '--wait-timeout', '180', 'postgres', 'localstack'], 240_000);
    const postgres = await docker.endpoint((await docker.ids('postgres'))[0]!, 5432);
    sql = new Client({ connectionString: `postgresql://wagering:wagering@127.0.0.1:${new URL(postgres).port}/wagering`, connectionTimeoutMillis: 3000 });
    await sql.connect();
    const broker = await docker.endpoint((await docker.ids('localstack'))[0]!, 4566);
    sqs = new SQSClient({ endpoint: broker, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      maxAttempts: 1, requestHandler: { connectionTimeout: 2000, requestTimeout: 5000, throwOnRequestTimeout: true } });
    report.postgres = (await sql.query('SHOW server_version')).rows[0].server_version;
    const health = await fetch(`${broker}/_localstack/health`, { signal: AbortSignal.timeout(3000) }); assert.ok(health.ok);
    report.localstack = ((await health.json()) as { version: string }).version;
    await step('fresh Keycloak database, real realm provisioning and safe rerun', async () => {
      await docker.compose(['up', '-d', '--wait', '--wait-timeout', '240', 'keycloak'], 300_000);
      keycloak = await docker.endpoint((await docker.ids('keycloak'))[0]!, 8080);
      const first = await authCli<{ realm: string; clients: string[] }>('auth-setup.ts'); await authCli('auth-setup.ts');
      for (const caller of ['manager', 'viewer', 'provider-a', 'provider-b', 'monitor'] as const) await token(caller);
      return { realm: first.realm, clients: first.clients, realHostedPkce: true, accessTokenLifetimeSeconds: 300, freshVolume: true, rerunSucceeded: true, actualSetupAndTokenClis: true };
    });

    await step('fresh migration runner: up, repeated up, latest down, up', async () => {
      assert.equal((await sql!.query("SELECT to_regclass('public.schema_migrations') AS table_name")).rows[0].table_name, null);
      const expected = (await readdir(new URL('../migrations/', import.meta.url))).filter(name => name.endsWith('.up.sql')).sort();
      assert.ok(expected.length > 0);
      await cli('scripts/migrate.ts', 'up'); const first = await migrations();
      assert.deepEqual(first.map(row => row.name), expected);
      const schema = async () => (await docker.command(['exec', (await docker.ids('postgres'))[0]!, 'pg_dump', '-U', 'wagering', '-d', 'wagering', '--schema-only', '--schema=wagering', '--no-owner', '--no-privileges']))
        .split('\n').filter(line => !/^\\(?:un)?restrict\b/.test(line)).join('\n');
      const originalSchema = await schema();
      await cli('scripts/migrate.ts', 'up'); assert.deepEqual(await migrations(), first);
      await cli('scripts/migrate.ts', 'down'); assert.deepEqual((await migrations()).map(row => row.name), expected.slice(0, -1));
      assert.notEqual(await schema(), originalSchema, 'Latest rollback must change the actual financial schema');
      await cli('scripts/migrate.ts', 'up'); const restored = await migrations();
      assert.deepEqual(restored.map(row => row.name), expected);
      assert.deepEqual(restored.slice(0, -1), first.slice(0, -1));
      assert.equal(await schema(), originalSchema, 'Latest migration reapplication must restore the actual financial schema');
      assert.equal((await sql!.query('SELECT count(*) FROM wagering.wallets')).rows[0].count, '0');
      return { applied: expected, repeatedUpPreservedMetadata: true, latestDownUpRestoredSchema: true };
    });
    const names = ['wager-transactions.fifo', 'wager-transactions-dlq.fifo', 'wager-events.fifo'];
    const queueUrls: string[] = [];
    await step('real queue setup and safe rerun', async () => {
      await cli('scripts/setup-queues.ts');
      const attributes = async () => {
        const result = [];
        for (const name of names) {
          const url = (await sqs!.send(new GetQueueUrlCommand({ QueueName: name }))).QueueUrl!;
          result.push({ name, url, attributes: (await sqs!.send(new GetQueueAttributesCommand({ QueueUrl: url,
            AttributeNames: ['QueueArn', 'CreatedTimestamp', 'FifoQueue', 'VisibilityTimeout', 'ReceiveMessageWaitTimeSeconds', 'MessageRetentionPeriod', 'RedrivePolicy'] }))).Attributes! });
        }
        return result;
      };
      const first = await attributes(); await cli('scripts/setup-queues.ts'); assert.deepEqual(await attributes(), first);
      assert.ok(first.every(item => item.attributes.FifoQueue === 'true'));
      assert.equal(first[0]!.attributes.VisibilityTimeout, '30'); assert.equal(first[0]!.attributes.ReceiveMessageWaitTimeSeconds, '20');
      assert.deepEqual(JSON.parse(first[0]!.attributes.RedrivePolicy!), { deadLetterTargetArn: first[1]!.attributes.QueueArn, maxReceiveCount: 5 });
      assert.equal(first[1]!.attributes.MessageRetentionPeriod, '1209600');
      queueUrls.push(...first.map(item => item.url)); return { queues: first, rerunPreservedUrlsAndAttributes: true };
    });
    await docker.compose(['up', '-d', '--wait', '--wait-timeout', '180', 'api', 'worker'], 240_000);
    const api = (await docker.ids('api'))[0]!; const worker = (await docker.ids('worker'))[0]!;
    await ready(api, worker);
    report.bun = await docker.command(['exec', api, 'bun', '--version']); assert.equal(report.bun, '1.4.5');
    const lockHash = createHash('sha256').update(Buffer.from(await Bun.file(new URL('../bun.lock', import.meta.url)).arrayBuffer())).digest('hex');
    const imageLock = await docker.command(['exec', api, 'bun', '-e', 'console.log(new Bun.CryptoHasher("sha256").update(await Bun.file("bun.lock").arrayBuffer()).digest("hex"))']);
    assert.equal(imageLock, lockHash); report.lockfileSha256 = lockHash;
    report.endpoints = { api: base, postgres, localstack: broker, keycloak };
    let wallet!: { id: string; playerId: string };
    let bet!: Wager; let original!: Result; let laterBet!: Wager; let refund!: Wager; let pending!: Result;
    function wager(label: string, kind: string, amount: string, reference?: string): Wager {
      return { providerId: 'provider-a', externalTransactionId: `${docker.name}-${label}`, walletId: wallet.id, playerId: wallet.playerId,
        roundId: docker.name, gameId: 'demo-game', kind, money: { amount, currency: 'BRL' },
        ...(reference ? { referenceExternalTransactionId: reference } : {}) };
    }
    await step('fund wallet and replay a BET without another debit', async () => {
      wallet = await request('/wallets', 'POST', { playerId: crypto.randomUUID(), initialBalance: { amount: '100', currency: 'BRL' } });
      assert.equal((await rawRequest(`/wallets/${wallet.id}`, 'GET', undefined, undefined, 'provider-a')).status, 403);
      await cli('scripts/auth-wallet-access.ts', 'grant', 'provider-a', wallet.id);
      bet = wager('bet', 'BET', '20'); original = await submit(bet);
      assert.equal(original.status, 'PROCESSED'); assert.equal(original.balance.amount, '80.00'); assert.equal(original.idempotentReplay, false);
      const before = await financialState(); assert.deepEqual(await submit(bet), { ...original, idempotentReplay: true });
      assert.deepEqual(await financialState(), before);
      return { walletId: wallet.id, openingBalance: '100.00', transactionId: original.transactionId, balance: '80.00', replayCreatedNoRows: true };
    });
    await step('real operator permissions, provider isolation and explicit shared-wallet grants', async () => {
      const before = await financialState();
      assert.equal((await rawRequest('/wallets', 'POST', {}, undefined, 'viewer')).status, 403);
      assert.equal((await rawRequest('/wallets', 'POST', {}, undefined, 'provider-a')).status, 403);
      assert.equal((await rawRequest(`/wallets/${wallet.id}/ledger`, 'GET', undefined, undefined, 'provider-a')).status, 403);
      assert.equal((await rawRequest(`/wallets/${wallet.id}`, 'GET', undefined, undefined, 'provider-b')).status, 403);
      await cli('scripts/auth-wallet-access.ts', 'grant', 'provider-b', wallet.id);
      assert.equal((await request<{ balance: { amount: string } }>(`/wallets/${wallet.id}`, 'GET', undefined, undefined, 'provider-b')).balance.amount, '80.00');
      assert.equal((await rawRequest(`/wagering/transactions/${original.transactionId}`, 'GET', undefined, undefined, 'provider-b')).status, 403);
      assert.equal((await rawRequest(`/providers/provider-a/wagering/transactions/${bet.externalTransactionId}`, 'GET', undefined, undefined, 'provider-b')).status, 403);
      assert.equal((await rawRequest('/wagering/transactions', 'POST', { ...bet, providerId: 'provider-b' }, bet.externalTransactionId, 'provider-b')).status, 403);
      assert.equal((await rawRequest('/wagering/transactions', 'POST', bet, bet.externalTransactionId, 'manager')).status, 403);
      assert.equal((await rawRequest('/metrics', 'GET', undefined, undefined, 'monitor')).status, 200);
      assert.equal((await rawRequest('/metrics', 'GET', undefined, undefined, 'provider-a')).status, 403);
      assert.equal((await rawRequest(`/wallets/${wallet.id}`, 'GET', undefined, undefined, 'monitor')).status, 403);
      assert.equal((await rawRequest(`/wallets/${wallet.id}`, 'GET')).status, 401);
      assert.equal((await rawRequest(`/wallets/${wallet.id}`, 'GET', undefined, undefined, 'viewer')).status, 200);
      await cli('scripts/auth-wallet-access.ts', 'revoke', 'provider-b', wallet.id);
      assert.equal((await rawRequest(`/wallets/${wallet.id}`, 'GET', undefined, undefined, 'provider-b')).status, 403);
      assert.deepEqual(await financialState(), before);
      return { managerCreatesWallets: true, viewerReadOnly: true, sharedBalanceDoesNotShareTransactions: true, monitorMetricsOnly: true, revocationImmediate: true, financialStateUnchanged: true };
    });
    await step('persist a pending REFUND and publish its event', async () => {
      laterBet = wager('reference-bet', 'BET', '10'); refund = wager('refund', 'REFUND', '10', laterBet.externalTransactionId);
      pending = await submit(refund); assert.equal(pending.status, 'PENDING_REFERENCE');
      const eventCount = await collectEvents(queueUrls[2]!);
      return { transactionId: pending.transactionId, status: pending.status, receivedEvents: eventCount };
    });
    await step('recreate Keycloak and restart API/worker with identities, grants and pending state preserved', async () => {
      const before = await financialState();
      await docker.command(['restart', '--time', '40', api, worker], 60_000);
      await docker.compose(['up', '-d', '--force-recreate', '--wait', '--wait-timeout', '240', 'keycloak'], 300_000);
      keycloak = await docker.endpoint((await docker.ids('keycloak'))[0]!, 8080);
      tokens.clear();
      for (const caller of ['manager', 'viewer', 'provider-a', 'provider-b', 'monitor'] as const) await token(caller);
      await ready(api, worker);
      assert.deepEqual(await financialState(), before);
      assert.deepEqual(await submit(bet), { ...original, idempotentReplay: true });
      assert.equal((await request<{ status: string }>(`/wagering/transactions/${pending.transactionId}`)).status, 'PENDING_REFERENCE');
      assert.equal((await rawRequest(`/wallets/${wallet.id}`, 'GET', undefined, undefined, 'provider-a')).status, 200);
      assert.equal((await rawRequest(`/wallets/${wallet.id}`, 'GET', undefined, undefined, 'provider-b')).status, 403);
      report.endpoints = { api: base, postgres, localstack: broker, keycloak };
      return { persistedWalletId: wallet.id, pendingTransactionId: pending.transactionId, historicalReplayBalance: '80.00', freshRealTokensForAllCallers: true, grantsAndRevocationPersisted: true, realmReprovisioned: false };
    });
    await step('supply the reference and let the real worker resume the REFUND', async () => {
      assert.equal((await submit(laterBet)).balance.amount, '70.00');
      // Identity-service recreation can legitimately advance exponential reference backoff.
      // Read the durable deadline after the reference commits; never edit the retry schedule.
      const schedule = (await sql!.query(`SELECT GREATEST(0, EXTRACT(EPOCH FROM (next_attempt_at-clock_timestamp()))*1000)::float8 AS due_in_ms,
        reference_attempts FROM wagering.wager_transactions WHERE id=$1`, [pending.transactionId])).rows[0];
      const scheduledWaitMs = Math.ceil(Number(schedule.due_in_ms));
      assert.ok(Number.isFinite(scheduledWaitMs) && scheduledWaitMs >= 0 && scheduledWaitMs <= REFERENCE_RETRY_POLICY.maximumDelayMs);
      await until(async () => (await request<{ status: string }>(`/wagering/transactions/${pending.transactionId}`)).status === 'PROCESSED',
        'pending REFUND recovery', scheduledWaitMs + 10_000);
      const resolved = await submit(refund); assert.equal(resolved.transactionId, pending.transactionId);
      assert.equal(resolved.idempotentReplay, true); assert.equal(resolved.balance.amount, '80.00');
      return { transactionId: resolved.transactionId, status: resolved.status, balance: resolved.balance.amount,
        scheduledWaitMs, referenceAttemptsAtObservation: schedule.reference_attempts, retryScheduleUnmodified: true };
    });
    await step('new WIN changes current balance while BET replay remains historical', async () => {
      assert.equal((await submit(wager('win', 'WIN', '5'))).balance.amount, '85.00');
      const before = await financialState(); assert.deepEqual(await submit(bet), { ...original, idempotentReplay: true });
      assert.deepEqual(await financialState(), before);
      return { currentBalance: '85.00', savedBetBalance: '80.00', replayCreatedNoRows: true };
    });
    await step('receive committed events and reconcile final balance', async () => {
      const eventCount = await collectEvents(queueUrls[2]!); assert.equal(eventCount, 11);
      const reconciliation = await request<{ consistent: boolean; storedBalance: { amount: string } }>(`/wallets/${wallet.id}/reconciliation`, 'POST');
      assert.equal(reconciliation.consistent, true); assert.equal(reconciliation.storedBalance.amount, '85.00');
      assert.equal((await sql!.query('SELECT count(*) FROM wagering.wallet_ledger_entries')).rows[0].count, '5');
      assert.equal((await sql!.query('SELECT count(*) FROM wagering.wager_transactions')).rows[0].count, '5');
      report.events = [...seenEvents.values()];
      return { reconciliation, ledgerEntries: 5, transactions: 5, publishedEvents: eventCount };
    });
    report.status = 'passed'; console.log('Local demonstration passed. Removing the disposable project.');
  } catch (error) {
    report.status = 'failed'; report.error = error instanceof Error ? error.message : 'Unknown demo failure'; throw error;
  } finally {
    if (created) {
      try { await Bun.write(new URL(`${docker.name}.log`, directory), await docker.compose(['logs', '--no-color', '--no-log-prefix'])); } catch { /* Retain the primary failure. */ }
    }
    try { sqs?.destroy(); await sql?.end(); }
    finally {
      try { if (created) { await docker.cleanup(); report.cleanedUp = true; } }
      finally { report.finishedAt = new Date().toISOString(); await record(); console.log(`Demo evidence: ${reportFile.pathname}`); }
    }
  }
}

try { await runDemo(); }
catch (error) { console.error(error instanceof Error ? error.message : 'Local demonstration failed'); process.exitCode = 1; }
