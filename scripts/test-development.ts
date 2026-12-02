import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { Client } from 'pg';
import { GetQueueUrlCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { credentialsFromEnvironment } from '../infra/keycloak/realm';
import { loadEnvironment } from '../src/config/environment';
import { loadAuthEnvironment } from '../src/modules/auth/auth-environment';
import { exchangeToken } from './lib/keycloak-token';
import { updateProviderWalletAccess } from './lib/provider-wallet-access';
import { operatorLogin } from '../tests/auth/realm-flow';

type Wallet = { id: string; playerId: string; balance: { amount: string } };
type Result = { transactionId: string; status: string; idempotentReplay: boolean; balance: { amount: string } };
type Wager = { providerId: string; externalTransactionId: string; playerId: string; walletId: string;
  roundId: string; gameId: string; kind: string; money: { amount: string; currency: string }; referenceExternalTransactionId?: string };

/** Intentionally retains new development records; never invokes fixture cleanup or schema reset. */
async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log('test:development: exercises the existing localhost API/worker/Keycloak and wagering development database. Adds three wallets and retains all data. Reports go to logs/development/. No resets, migrations or queue consumption.'); return;
  }
  assert.equal(args.length, 0, 'Use test:development without arguments');
  const environment = loadEnvironment(); const dbUrl = new URL(environment.databaseUrl);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(dbUrl.hostname) && dbUrl.pathname === '/wagering' && !dbUrl.search && !dbUrl.hash,
    'This scenario requires the local wagering development database');
  const brokerUrl = new URL(environment.sqsEndpoint ?? 'http://127.0.0.1:4566');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(brokerUrl.hostname) && ['http:', 'https:'].includes(brokerUrl.protocol) &&
    !brokerUrl.username && !brokerUrl.password && !brokerUrl.search && !brokerUrl.hash && brokerUrl.pathname === '/', 'Expected local development broker');
  const api = `http://localhost:${environment.port}`;
  const keycloak = process.env.KEYCLOAK_ADMIN_URL ?? process.env.KEYCLOAK_PUBLIC_URL ?? 'http://localhost:8080';
  const credentials = credentialsFromEnvironment();
  const directory = new URL('../logs/development/', import.meta.url); await mkdir(directory, { recursive: true });
  const runId = `dev-${crypto.randomUUID()}`; const wallets: { label: string; id: string; playerId: string }[] = [];
  const checks: string[] = []; const report: Record<string, unknown> = { runId, startedAt: new Date().toISOString(), retainedData: true, wallets, checks };
  const reportFile = new URL(`${runId}.json`, directory);
  const save = () => Bun.write(reportFile, JSON.stringify(report, null, 2) + '\n');
  const db = new Client({ connectionString: environment.databaseUrl, connectionTimeoutMillis: 3000, query_timeout: 5000, statement_timeout: 5000 });
  const sqs = new SQSClient({ endpoint: brokerUrl.origin, region: environment.awsRegion, credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test', secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test' }, maxAttempts: 1,
    requestHandler: { connectionTimeout: 2000, requestTimeout: 5000 } });
  try {
    await save(); await db.connect();
    const readiness = await fetch(`${api}/health/ready`, { signal: AbortSignal.timeout(10000) }); assert.equal(readiness.status, 200, 'Start the local system with bun run app:up');
    const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName: environment.inputQueueName })); assert.ok(QueueUrl);
    // Existing hosted S256 login: no realm changes, password grant or auth bypass.
    const manager = await (await operatorLogin(keycloak, credentials.redirectUri, 'operator-manager', credentials.manager)).complete();
    const provider = await exchangeToken(keycloak, { grant_type: 'client_credentials', client_id: 'provider-a', client_secret: credentials.providerA });
    const providers = Object.values(loadAuthEnvironment().providers); assert.ok(providers.includes('provider-a'));
    async function request(path: string, token: string, method = 'GET', body?: unknown, key?: string) {
      const response = await fetch(`${api}${path}`, { method, signal: AbortSignal.timeout(15000), headers: {
        Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Correlation-Id': runId,
        ...(key ? { 'Idempotency-Key': key } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const value = await response.json() as Result & Wallet & { failureCode?: string; consistent?: boolean };
      return { status: response.status, value };
    }
    async function open(label: string) {
      const result = await request('/wallets', manager.access_token, 'POST', { playerId: crypto.randomUUID(), initialBalance: { amount: '100.00', currency: 'BRL' } });
      assert.equal(result.status, 201); const wallet = result.value as Wallet;
      wallets.push({ label, id: wallet.id, playerId: wallet.playerId }); await save();
      await updateProviderWalletAccess(environment.databaseUrl, providers, 'grant', 'provider-a', wallet.id); return wallet;
    }
    function wager(wallet: Wallet, label: string, kind: string, amount: string, reference?: string): Wager {
      return { providerId: 'provider-a', externalTransactionId: `${runId}:${label}`, playerId: wallet.playerId, walletId: wallet.id,
        roundId: runId, gameId: 'development-scenario', kind, money: { amount, currency: 'BRL' },
        ...(reference ? { referenceExternalTransactionId: reference } : {}) };
    }
    const submit = (body: Wager) => request('/wagering/transactions', provider.access_token, 'POST', body, body.externalTransactionId);
    async function applied(body: Wager, balance: string) {
      const result = await submit(body); assert.equal(result.status, 200); assert.equal(result.value.status, 'PROCESSED'); assert.equal(result.value.balance.amount, balance); return result.value as Result;
    }
    async function until(check: () => Promise<boolean>, label: string) {
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) { if (await check()) return; await Bun.sleep(500); }
      throw new Error(`Timed out: ${label}`);
    }
    const happy = await open('mixed operations');
    const bet = wager(happy, 'bet', 'BET', '20.00'); await applied(bet, '80.00');
    const win = wager(happy, 'win', 'WIN', '35.00'); const winResult = await applied(win, '115.00');
    await applied(wager(happy, 'loss', 'LOSS', '0.00'), '115.00');
    const refundable = wager(happy, 'refundable-bet', 'BET', '10.00'); await applied(refundable, '105.00');
    await applied(wager(happy, 'refund', 'REFUND', '10.00', refundable.externalTransactionId), '115.00');
    await applied(wager(happy, 'rollback-win', 'ROLLBACK', '35.00', win.externalTransactionId), '80.00');
    const replay = await submit(win); assert.equal(replay.status, 200); assert.equal(replay.value.transactionId, winResult.transactionId);
    assert.equal(replay.value.idempotentReplay, true); assert.equal(replay.value.balance.amount, '115.00');
    assert.equal((await submit({ ...bet, money: { amount: '21.00', currency: 'BRL' } })).status, 409);
    const rejected = await submit(wager(happy, 'insufficient', 'BET', '1000.00')); assert.equal(rejected.status, 422); assert.equal(rejected.value.failureCode, 'INSUFFICIENT_FUNDS');
    checks.push('All public operation kinds, historical replay, conflict and insufficient-funds rejection'); await save();

    const race = await open('competing bets');
    const results = await Promise.all(['race-a', 'race-b'].map(label => submit(wager(race, label, 'BET', '80.00'))));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 422]);
    checks.push('Two simultaneous 80.00 bets leave 20.00 and one debit'); await save();

    const queued = await open('queued out-of-order reference');
    const reference = wager(queued, 'queue-bet', 'BET', '7.00');
    const refund = wager(queued, 'queue-refund', 'REFUND', '7.00', reference.externalTransactionId);
    async function send(body: Wager) {
      await sqs.send(new SendMessageCommand({ QueueUrl, MessageGroupId: body.walletId, MessageDeduplicationId: body.externalTransactionId,
        MessageBody: JSON.stringify({ messageId: body.externalTransactionId, type: 'WagerTransactionRequested', occurredAt: new Date().toISOString(), correlationId: runId,
          data: { ...body, idempotencyKey: body.externalTransactionId } }) }));
    }
    await send(refund);
    await until(async () => (await db.query('SELECT status FROM wagering.wager_transactions WHERE provider_id=$1 AND external_transaction_id=$2', ['provider-a', refund.externalTransactionId])).rows[0]?.status === 'PENDING_REFERENCE', 'worker accepts pending refund');
    await send(reference); await send(wager(queued, 'queue-win', 'WIN', '12.50'));
    await until(async () => (await db.query('SELECT status FROM wagering.wager_transactions WHERE provider_id=$1 AND external_transaction_id=$2', ['provider-a', refund.externalTransactionId])).rows[0]?.status === 'PROCESSED', 'reference continuation');
    const ids = wallets.map(w => w.id);
    await until(async () => {
      const row = (await db.query(`SELECT balance,(SELECT count(*)::int FROM wagering.outbox_messages
        WHERE aggregate_id=ANY($1::uuid[]) AND published_at IS NULL) AS pending FROM wagering.wallets WHERE id=$2`, [ids, queued.id])).rows[0];
      return row.pending === 0 && row.balance === '112.50';
    }, 'queued work and publication drain');
    checks.push('Real worker inbox, pending reference continuation and outbox publication');
    const expected = ['80.00', '20.00', '112.50'];
    for (const [index, wallet] of wallets.entries()) {
      const current = await request(`/wallets/${wallet.id}`, provider.access_token); assert.equal(current.status, 200); assert.equal(current.value.balance.amount, expected[index]);
      const audit = await request(`/wallets/${wallet.id}/reconciliation`, manager.access_token, 'POST'); assert.equal(audit.status, 200); assert.equal(audit.value.consistent, true);
    }
    const totals = (await db.query(`SELECT
      (SELECT count(*)::int FROM wagering.wager_transactions WHERE wallet_id=ANY($1::uuid[])) AS transactions,
      (SELECT count(*)::int FROM wagering.wallet_ledger_entries WHERE wallet_id=ANY($1::uuid[])) AS ledger_entries,
      (SELECT count(*)::int FROM wagering.outbox_messages WHERE aggregate_id=ANY($1::uuid[])) AS outbox_events,
      (SELECT count(*)::int FROM wagering.inbox_messages WHERE message_id LIKE $2) AS inbox_messages`, [ids, `${runId}:%`])).rows[0];
    assert.deepEqual(totals, { transactions: 15, ledger_entries: 12, outbox_events: 28, inbox_messages: 3 });
    report.totals = totals; report.expectedBalances = expected; checks.push('All three wallets reconcile and retained row counts match'); report.status = 'passed';
    console.log(JSON.stringify({ runId, wallets: wallets.map((w, i) => ({ ...w, balance: expected[i] })), ...totals }, null, 2));
  } catch (error) {
    report.status = 'failed'; report.error = error instanceof assert.AssertionError ? 'Scenario assertion failed; inspect retained run data' : 'Development scenario failed; check local services and credentials';
    console.error(report.error); process.exitCode = 1;
  } finally {
    sqs.destroy(); await db.end().catch(() => {}); report.finishedAt = new Date().toISOString(); await save();
    console.log(`Retained development report: ${reportFile.pathname}`);
  }
}
await main().catch(() => {
  console.error('Development scenario could not start. Check the local configuration; use --help for usage.');
  process.exitCode = 1;
});
