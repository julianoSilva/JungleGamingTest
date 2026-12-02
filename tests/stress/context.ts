import assert from 'node:assert/strict';
import { RealIdentity } from '../auth/real-identity';
import { fixtureProviderClients } from '../auth/provider-fixture';
import { DeleteMessageBatchCommand, GetQueueAttributesCommand, GetQueueUrlCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { IsolatedDockerProject } from '../../scripts/lib/isolated-docker-project';
import { Measurements } from './measurements';
import { parallel, type StressOptions } from './options';
import { SqlConnection } from './sql-connection';

export interface Wallet { id: string; playerId: string; balance: { amount: string; currency: string }; version: number }
export interface Wager { providerId: string; externalTransactionId: string; walletId: string; playerId: string; roundId: string; gameId: string; kind: string; money: { amount: string; currency: string }; referenceExternalTransactionId?: string }
export interface Result { transactionId: string; status: string; balance: { amount: string; currency: string }; idempotentReplay: boolean; failureCode?: string }
export interface Control { waiting: { action: string; ip: string }[]; inFlight: Record<string, number>; counts: Record<string, number> }
export const amount = (cents: bigint) => `${cents < 0n ? '-' : ''}${(cents < 0n ? -cents : cents) / 100n}.${String((cents < 0n ? -cents : cents) % 100n).padStart(2, '0')}`;
export const cents = (value: string) => { assert.match(value, /^-?\d+\.\d{2}$/); return BigInt(value.replace('.', '')); };
export async function until(check: () => Promise<boolean>, description: string, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await check()) return; await Bun.sleep(100); }
  throw new Error(`Stress checkpoint timed out: ${description}`);
}
export class StressContext {
  readonly identity = new RealIdentity('stress');
  readonly fetch = this.identity.fetch;
  readonly docker: IsolatedDockerProject;
  readonly controller = new AbortController();
  readonly measurements = new Measurements();
  current: Measurements | undefined;
  readonly resources: unknown[] = [];
  readonly observations: unknown[] = [];
  readonly clockAdjustments: string[] = [];
  sql!: SqlConnection; sqs!: SQSClient; apis: string[] = []; workers: string[] = []; apiUrls: string[] = [];
  input = ''; events = ''; dlq = ''; proxy = ''; databaseUrl = ''; broker = '';
  created = false; delivered = 0; duplicateEvents = 0;
  private infrastructure: string[] = [];
  readonly seen = new Set<string>(); readonly deadLetters = new Map<string, string>();
  private sequence = 0; private apiSequence = 0;
  constructor(readonly options: StressOptions, composeFile = new URL('./compose.yaml', import.meta.url)) {
    this.docker = new IsolatedDockerProject('stress', composeFile, this.identity.environment());
  }
  get batch() { return Math.max(5, Math.ceil(this.options.operations / 20)); }
  id(label = 'op') { return `${label}-${this.options.seed}-${++this.sequence}`; }
  work<T>(count: number, action: (i: number) => Promise<T>, concurrency = this.options.concurrency) { return parallel(count, concurrency, index => { this.controller.signal.throwIfAborted(); return action(index); }); }
  async initialize() {
    await this.docker.compose(['config', '--quiet']); this.created = true;
    await this.identity.initialize(this.docker);
    await this.docker.compose(['up', '-d', '--build', '--wait', '--wait-timeout', '180', '--scale', 'api=3', '--scale', 'worker=3'], 360_000);
    this.controller.signal.throwIfAborted();
    this.apis = await this.docker.ids('api'); this.workers = await this.docker.ids('worker'); assert.equal(this.apis.length, 3); assert.equal(this.workers.length, 3);
    const db = await this.docker.endpoint((await this.docker.ids('postgres'))[0]!, 5432);
    this.databaseUrl = `postgresql://wagering:wagering@127.0.0.1:${new URL(db).port}/wagering`; await this.connectSql();
    this.broker = await this.docker.endpoint((await this.docker.ids('localstack'))[0]!, 4566);
    this.proxy = await this.docker.endpoint((await this.docker.ids('sqs-proxy'))[0]!, 4570);
    this.infrastructure = (await Promise.all(['postgres', 'localstack', 'sqs-proxy', 'keycloak'].map(service => this.docker.ids(service)))).flat();
    this.sqs = new SQSClient({ endpoint: this.broker, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      maxAttempts: 1, requestHandler: { connectionTimeout: 2000, requestTimeout: 5000, throwOnRequestTimeout: true } });
    const queues = await Promise.all(['wager-transactions.fifo', 'wager-events.fifo', 'wager-transactions-dlq.fifo'].map(async QueueName => (await this.sqs.send(new GetQueueUrlCommand({ QueueName }))).QueueUrl!));
    this.input = queues[0]!; this.events = queues[1]!; this.dlq = queues[2]!;
    await this.sql.query('CREATE TABLE public.stress_event_inbox(event_id uuid PRIMARY KEY,payload jsonb NOT NULL)');
    await this.refreshApis(); for (const worker of this.workers) await this.readyWorker(worker);
    const instances = await Promise.all([...this.apis, ...this.workers].map(id => this.docker.inspect(id)));
    assert.equal(new Set(instances.map(item => item.State.Pid)).size, 6);
  }
  async connectSql() {
    if (this.sql) await this.sql.end().catch(() => {});
    this.sql = new SqlConnection(this.databaseUrl, this.controller.signal); await this.sql.connect();
  }
  observe(channel: string, elapsed: number, status: string, error = false) { this.measurements.observe(channel, elapsed, status, error); this.current?.observe(channel, elapsed, status, error); }
  async request<T = Record<string, unknown>>(path: string, body?: unknown, headers: Record<string, string> = {}, index = this.apiSequence++) {
    const start = performance.now();
    const channel = path.startsWith('/health') || path === '/metrics' ? 'http.diagnostic' : 'http.workload';
    try {
      const response = await this.fetch(`${this.apiUrls[index % this.apiUrls.length]}${path}`, { method: body === undefined ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(15_000)]) });
      const parsed = await response.json() as T; this.observe(channel, performance.now() - start, String(response.status), response.status >= 500);
      return { status: response.status, body: parsed };
    } catch (error) { this.observe(channel, performance.now() - start, 'transport_error', true); throw error; }
  }
  async open(initialBalance = '100.00', playerId = crypto.randomUUID()) {
    const response = await this.request<Wallet>('/wallets', { playerId, initialBalance: { amount: initialBalance, currency: 'BRL' } });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    await this.sql.query('INSERT INTO wagering.provider_wallet_access(provider_id,wallet_id) SELECT unnest($1::text[]),$2::uuid',
      [Object.keys(fixtureProviderClients), response.body.id]);
    return response.body;
  }
  wager(wallet: Wallet, kind = 'BET', value = '0.01', reference?: string): Wager {
    return { providerId: 'stress', externalTransactionId: this.id(), walletId: wallet.id, playerId: wallet.playerId, roundId: 'stress-round', gameId: 'stress-game', kind,
      money: { amount: value, currency: 'BRL' }, ...(reference ? { referenceExternalTransactionId: reference } : {}) };
  }
  attempt(body: Wager, key = body.externalTransactionId, index?: number) {
    return this.request<Result & { code?: string }>('/wagering/transactions', body, { 'Idempotency-Key': key, 'X-Correlation-Id': `stress-${key}` }, index);
  }
  async submit(body: Wager, key = body.externalTransactionId) {
    const response = await this.attempt(body, key); assert.ok([200, 202, 422].includes(response.status), JSON.stringify(response)); return response.body;
  }
  async currentWallet(wallet: Wallet) { const response = await this.request<Wallet>(`/wallets/${wallet.id}`); assert.equal(response.status, 200); return response.body; }
  async reconcile(wallet: Wallet, expected?: string) {
    const response = await this.request<{ consistent: boolean; storedBalance: { amount: string }; difference: { amount: string } }>(`/wallets/${wallet.id}/reconciliation`, {});
    assert.equal(response.status, 200); assert.equal(response.body.consistent, true); if (expected) assert.equal(response.body.storedBalance.amount, expected); return response.body;
  }
  async count(table: 'wallets' | 'wager_transactions' | 'wallet_ledger_entries' | 'outbox_messages' | 'inbox_messages', wallet?: Wallet) {
    const key = table === 'wallets' ? 'id' : table === 'outbox_messages' ? 'aggregate_id' : 'wallet_id';
    assert.ok(table !== 'inbox_messages' || !wallet);
    return Number((await this.sql.query(`SELECT count(*) FROM wagering.${table}${wallet ? ` WHERE ${key}=$1` : ''}`, wallet ? [wallet.id] : [])).rows[0]!.count);
  }
  async snapshot(wallet: Wallet) {
    return { wallet: (await this.sql.query('SELECT balance,version FROM wagering.wallets WHERE id=$1', [wallet.id])).rows,
      transactions: (await this.sql.query('SELECT id,status,result FROM wagering.wager_transactions WHERE wallet_id=$1 ORDER BY id', [wallet.id])).rows,
      ledger: (await this.sql.query('SELECT * FROM wagering.wallet_ledger_entries WHERE wallet_id=$1 ORDER BY id', [wallet.id])).rows,
      outbox: (await this.sql.query('SELECT id,payload FROM wagering.outbox_messages WHERE aggregate_id=$1 ORDER BY id', [wallet.id])).rows };
  }
  async send(body: Wager, messageId = crypto.randomUUID(), group = body.walletId, key = body.externalTransactionId) {
    await this.sendRaw(this.input, JSON.stringify({ messageId, type: 'WagerTransactionRequested', occurredAt: new Date().toISOString(), correlationId: messageId,
      data: { ...body, idempotencyKey: key } }), group); return messageId;
  }
  async sendRaw(queue: string, body: string, group: string) {
    const start = performance.now();
    try { await this.sqs.send(new SendMessageCommand({ QueueUrl: queue, MessageBody: body, MessageGroupId: group, MessageDeduplicationId: crypto.randomUUID() }));
      this.observe('sqs.send', performance.now() - start, 'confirmed'); }
    catch (error) { this.observe('sqs.send', performance.now() - start, 'error', true); throw error; }
  }
  async transaction(body: Wager, timeout = 45_000) {
    let result: Result | undefined;
    await until(async () => { const row = (await this.sql.query('SELECT result FROM wagering.wager_transactions WHERE provider_id=$1 AND external_transaction_id=$2', [body.providerId, body.externalTransactionId])).rows[0];
      if (row?.result) { result = row.result; return true; } return false; }, `transaction ${body.externalTransactionId}`, timeout);
    return result!;
  }
  async terminal(body: Wager, status = 'PROCESSED') {
    await until(async () => (await this.sql.query('SELECT status FROM wagering.wager_transactions WHERE provider_id=$1 AND external_transaction_id=$2', [body.providerId, body.externalTransactionId])).rows[0]?.status === status, `${status} ${body.externalTransactionId}`);
    return this.submit(body);
  }
  async control(settings?: Record<string, boolean>): Promise<Control> {
    const response = await fetch(`${this.proxy}/control`, { ...(settings ? { method: 'POST', body: JSON.stringify(settings) } : {}), signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200); return response.json() as Promise<Control>;
  }
  async drain(timeout = this.options.drainTimeout * 1000) {
    await until(async () => (await this.sql.query('SELECT count(*) FROM wagering.outbox_messages WHERE published_at IS NULL')).rows[0]!.count === '0', 'outbox drain including natural leases', timeout);
    const rows = (await this.sql.query('SELECT id,payload FROM wagering.outbox_messages')).rows;
    const expected = new Map(rows.map(row => [row.id as string, row.payload]));
    if ([...expected.keys()].every(id => this.seen.has(id))) return;
    let quiet = 0;
    await until(async () => {
      const response = await this.sqs.send(new ReceiveMessageCommand({ QueueUrl: this.events, MaxNumberOfMessages: 10, WaitTimeSeconds: 1, VisibilityTimeout: 30 }));
      const messages = response.Messages ?? []; quiet = messages.length ? 0 : quiet + 1;
      const batch: { event_id: string; payload: unknown }[] = [];
      for (const message of messages) {
        const payload = JSON.parse(message.Body!); assert.deepEqual(payload, expected.get(payload.eventId), 'Uncommitted/changed integration envelope');
        this.delivered++; if (this.seen.has(payload.eventId)) this.duplicateEvents++; this.seen.add(payload.eventId); batch.push({ event_id: payload.eventId, payload });
      }
      if (messages.length) {
        await this.sql.query('INSERT INTO public.stress_event_inbox SELECT event_id,payload FROM jsonb_to_recordset($1::jsonb) AS t(event_id uuid,payload jsonb) ON CONFLICT DO NOTHING', [JSON.stringify(batch)]);
        const deleted = await this.sqs.send(new DeleteMessageBatchCommand({ QueueUrl: this.events, Entries: messages.map((message, index) => ({ Id: String(index), ReceiptHandle: message.ReceiptHandle! })) }));
        assert.equal(deleted.Failed?.length ?? 0, 0);
      }
      return quiet >= 2 && [...expected.keys()].every(id => this.seen.has(id));
    }, 'all committed integration events received', timeout);
    assert.equal((await this.sql.query('SELECT count(*) FROM public.stress_event_inbox')).rows[0]!.count, String(expected.size));
  }
  async collectDlq(expectedIds: string[]) {
    await until(async () => {
      const response = await this.sqs.send(new ReceiveMessageCommand({ QueueUrl: this.dlq, MaxNumberOfMessages: 10, WaitTimeSeconds: 1, VisibilityTimeout: 30, MessageAttributeNames: ['All'] }));
      const messages = response.Messages ?? [];
      for (const message of messages) { let id: string; try { id = JSON.parse(message.Body!).messageId ?? message.Body!; } catch { id = message.Body!; }
        this.deadLetters.set(id, message.MessageAttributes?.FailureCode?.StringValue ?? 'broker_redrive'); }
      if (messages.length) { const result = await this.sqs.send(new DeleteMessageBatchCommand({ QueueUrl: this.dlq, Entries: messages.map((message, i) => ({ Id: String(i), ReceiptHandle: message.ReceiptHandle! })) })); assert.equal(result.Failed?.length ?? 0, 0); }
      return expectedIds.every(id => this.deadLetters.has(id));
    }, 'expected DLQ messages', 60_000);
  }
  async audit() {
    assert.equal((await this.sql.query(`SELECT w.id FROM wagering.wallets w WHERE balance<0 OR balance<>(SELECT COALESCE(sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END),0) FROM wagering.wallet_ledger_entries WHERE wallet_id=w.id)`)).rowCount, 0, 'Wallet/ledger discrepancy');
    assert.equal((await this.sql.query(`SELECT t.id FROM wagering.wager_transactions t LEFT JOIN wagering.wallet_ledger_entries l ON l.transaction_id=t.id GROUP BY t.id HAVING count(l.id)<>CASE WHEN t.status='PROCESSED' AND t.kind<>'LOSS' THEN 1 ELSE 0 END`)).rowCount, 0, 'Transaction ledger cardinality');
    assert.equal((await this.sql.query(`SELECT t.id FROM wagering.wager_transactions t LEFT JOIN wagering.outbox_messages o ON o.payload->'data'->>'transactionId'=t.id::text
      GROUP BY t.id HAVING count(o.id) FILTER(WHERE o.event_type='WagerTransactionProcessed')<>CASE WHEN t.status='PROCESSED' THEN 1 ELSE 0 END
      OR count(o.id) FILTER(WHERE o.event_type='WagerTransactionRejected')<>CASE WHEN t.status='REJECTED' THEN 1 ELSE 0 END
      OR count(o.id) FILTER(WHERE o.event_type='WalletBalanceChanged')<>CASE WHEN t.status='PROCESSED' AND t.kind<>'LOSS' THEN 1 ELSE 0 END
      OR count(o.id) FILTER(WHERE o.event_type='WagerTransactionPendingReference')>1
      OR (t.status='PENDING_REFERENCE' AND count(o.id) FILTER(WHERE o.event_type='WagerTransactionPendingReference')<>1)`)).rowCount, 0, 'Transaction integration-event cardinality');
    await until(async () => (await this.sql.query('SELECT count(*) FROM wagering.inbox_messages WHERE processed_at IS NULL')).rows[0]!.count === '0', 'no stranded inbox');
    return { wallets: await this.count('wallets'), transactions: await this.count('wager_transactions'), ledger: await this.count('wallet_ledger_entries'), outbox: await this.count('outbox_messages'), inbox: await this.count('inbox_messages') };
  }
  async refreshApis() {
    this.apiUrls = await Promise.all(this.apis.map(id => this.docker.endpoint(id, 3000)));
    for (let i = 0; i < this.apiUrls.length; i++) await until(async () => { try { return (await this.request('/health/ready', undefined, {}, i)).status === 200; } catch { return false; } }, 'API readiness');
  }
  async readyWorker(id: string) {
    const url = await this.docker.endpoint(id, 3001);
    await until(async () => { try { return (await fetch(`${url}/metrics`, { signal: AbortSignal.timeout(3000) })).status === 200; } catch { return false; } }, 'worker readiness');
  }
  async startWorkers(ids = this.workers) { await this.docker.command(['start', ...ids]); for (const id of ids) await this.readyWorker(id); }
  async stopWorkers() {
    const ids = []; for (const id of this.workers) if ((await this.docker.inspect(id)).State.Running) ids.push(id);
    if (ids.length) { const start = performance.now(); await this.docker.command(['stop', '--time', '40', ...ids], 50_000); assert.ok(performance.now() - start < 40_000);
      for (const id of ids) assert.equal((await this.docker.inspect(id)).State.ExitCode, 0);
      await until(async () => ((await this.control()).inFlight.ReceiveMessage ?? 0) === 0, 'proxy long polls'); await Bun.sleep(21_000); }
  }
  async logs(ids = [...this.apis, ...this.workers]) {
    const outputs = await Promise.all(ids.map(id => this.docker.command(['logs', id])));
    return outputs.flatMap(out => out.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line) as Record<string, unknown>));
  }
  async sampleResources() {
    const output = await this.docker.command(['stats', '--no-stream', '--format', '{{json .}}', ...this.apis, ...this.workers, ...this.infrastructure], 10_000);
    const samples = output.split('\n').filter(Boolean).map(line => JSON.parse(line) as { Name: string; CPUPerc: string; MemUsage: string; PIDs: string });
    this.resources.push({ timestamp: new Date().toISOString(), samples }); return samples;
  }
  async sampleMetrics() {
    const targets = [...this.apis.map((id, i) => ({ id, url: this.apiUrls[i]! })), ...await Promise.all(this.workers.map(async id => ({ id, url: await this.docker.endpoint(id, 3001) })))];
    const samples = await Promise.all(targets.map(async target => {
      const start = performance.now();
      const response = await this.fetch(`${target.url}/metrics`, { signal: AbortSignal.timeout(5000) });
      this.observe('http.metrics', performance.now() - start, String(response.status), !response.ok); assert.equal(response.status, 200);
      const text = await response.text();
      return { id: target.id, values: text.split('\n').filter(line => /^wagering_(transactions_current|outbox_pending|outbox_oldest_age_seconds|reference_pending|reference_due|retries_total|lock_conflicts_total|duplicates_total|dlq_sends_total|outbox_send_attempts_total)(\{|\s)/.test(line)) };
    }));
    this.observations.push({ timestamp: new Date().toISOString(), samples }); return samples;
  }
  async queueDepth() {
    return (await this.sqs.send(new GetQueueAttributesCommand({ QueueUrl: this.input, AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'] }))).Attributes;
  }
}
