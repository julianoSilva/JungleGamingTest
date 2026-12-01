import { createServer, connect, type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createRecoveryFixture } from './recovery-fixture';

export class OperationalChild {
  readonly process: Bun.Subprocess<'ignore', 'ignore', 'pipe'>;
  readonly records: Record<string, unknown>[] = [];
  invalidLogLines = 0;
  readonly stderr: Promise<string>;
  private readonly replies = new Map<string, unknown>();
  private readonly waiting = new Map<string, (value: unknown) => void>();
  constructor(settings: Record<string, string>, role: 'api' | 'worker') {
    this.process = Bun.spawn([process.execPath, fileURLToPath(new URL('./fixtures/operational-child.ts', import.meta.url))], {
      env: { ...process.env, ...settings, TEST_OPERATIONAL_ROLE: role }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe',
      ipc: (reply: { type: string; line?: string }) => {
        if (reply.type === 'log') {
          try { this.records.push(JSON.parse(reply.line!)); } catch { this.invalidLogLines++; }
          return;
        }
        const waiter = this.waiting.get(reply.type);
        if (waiter) { this.waiting.delete(reply.type); waiter(reply); } else this.replies.set(reply.type, reply);
      },
    });
    this.stderr = new Response(this.process.stderr).text();
  }
  async waitFor(type: string): Promise<{ base: string }> {
    if (this.replies.has(type)) return this.replies.get(type) as { base: string };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        new Promise<{ base: string }>(resolve => this.waiting.set(type, value => resolve(value as { base: string }))),
        this.process.exited.then(code => { throw new Error(`Operational child exited before ${type}: ${code}`); }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Operational child timed out: ${type}`)), 8000); }),
      ]);
    } finally { clearTimeout(timer); this.waiting.delete(type); }
  }
  async breakObservability() { this.process.send({ type: 'break_observability' }); await this.waitFor('broken'); }
  async kill() { if (this.process.exitCode === null) this.process.kill(); await this.process.exited; await this.stderr; }
}

export async function createOperationalFixture() {
  const fixture = await createRecoveryFixture();
  const children: OperationalChild[] = []; const sockets = new Set<Socket>();
  const counts = { databaseConnections: 0, sqsRequests: 0 };
  let databaseUp = true; let sqsMode: 'up' | 'down' | 'stall' = 'up';
  const held = new Set<() => void>();
  const target = new URL(fixture.url);
  const upstreamAddress = { host: target.hostname === 'localhost' ? '127.0.0.1' : target.hostname, port: Number(target.port || 5432) };
  const databaseProxy = createServer(client => {
    counts.databaseConnections++;
    client.on('error', () => {});
    if (!databaseUp) { client.destroy(); return; }
    const upstream = connect(upstreamAddress);
    sockets.add(client); sockets.add(upstream);
    upstream.on('error', () => client.destroy());
    client.on('close', () => { sockets.delete(client); upstream.destroy(); });
    upstream.on('close', () => { sockets.delete(upstream); client.destroy(); });
    client.pipe(upstream).pipe(client);
  });
  // Bound the fixture itself so routing mistakes cannot consume the host's TCP range.
  databaseProxy.maxConnections = 64;
  try {
    await new Promise<void>((resolve, reject) => { databaseProxy.once('error', reject); databaseProxy.listen(0, '127.0.0.1', resolve); });
  } catch (error) { databaseProxy.close(); await fixture.dispose(); throw error; }
  const address = databaseProxy.address(); if (!address || typeof address === 'string') throw new Error('No database proxy address');
  target.hostname = '127.0.0.1'; target.port = String(address.port);
  const sqsProxy = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async request => {
    counts.sqsRequests++;
    if (sqsMode === 'down') return new Response('unavailable', { status: 503 });
    if (sqsMode === 'stall') return new Promise<Response>(resolve => {
      const finish = () => { held.delete(finish); resolve(new Response('unavailable', { status: 503 })); }; held.add(finish);
    });
    try {
      return await fetch(new URL(new URL(request.url).pathname, fixture.endpoint), { method: request.method, headers: request.headers,
        body: await request.arrayBuffer(), signal: request.signal });
    } catch { return new Response('unavailable', { status: 503 }); }
  } });
  const settings = { DATABASE_URL: target.toString(), SQS_ENDPOINT: sqsProxy.url.toString(), WORKER_METRICS_PORT: '0',
    SQS_INPUT_QUEUE_NAME: fixture.inputUrl.split('/').at(-1)!, SQS_DLQ_NAME: fixture.dlqUrl.split('/').at(-1)!, SQS_EVENTS_QUEUE_NAME: fixture.eventsUrl.split('/').at(-1)!,
    AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test' };
  const database = (up: boolean) => { databaseUp = up; if (!up) for (const socket of sockets) socket.destroy(); };
  const sqs = (mode: typeof sqsMode) => { sqsMode = mode; if (mode !== 'stall') for (const finish of [...held]) finish(); };
  return { ...fixture, counts, database, broker: sqs, brokerEndpoint: sqsProxy.url.toString(),
    async start(role: 'api' | 'worker' = 'api', overrides: Record<string, string> = {}) {
      const child = new OperationalChild({ ...settings, ...overrides }, role); children.push(child);
      return { child, base: (await child.waitFor('ready')).base };
    },
    async dispose() {
      database(true); sqs('up'); await Promise.all(children.map(child => child.kill()));
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => databaseProxy.close(() => resolve()));
      await sqsProxy.stop(true); await fixture.dispose();
    },
  };
}
