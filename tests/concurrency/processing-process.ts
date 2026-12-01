import { fileURLToPath } from 'node:url';
import type { WorkerCommand, WorkerReply, WorkItem } from './fixtures/protocol';

export class ProcessingProcess {
  readonly child: Bun.Subprocess<'ignore', 'ignore', 'pipe'>;
  readonly ready: Promise<Extract<WorkerReply, { type: 'ready' }>>;
  private readonly waiting = new Map<string, { resolve: (value: WorkerReply) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly stderr: Promise<string>;
  private resolveReady!: (value: Extract<WorkerReply, { type: 'ready' }>) => void;
  private rejectReady!: (error: Error) => void;
  private readonly startupTimer: ReturnType<typeof setTimeout>;

  constructor(databaseUrl: string) {
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    this.startupTimer = setTimeout(() => { this.rejectReady(new Error('Concurrency child startup timed out')); this.child.kill(); }, 20_000);
    this.child = Bun.spawn([process.execPath, fileURLToPath(new URL('./fixtures/processing-child.ts', import.meta.url))], {
      env: { ...process.env, TEST_WORKER_DATABASE_URL: databaseUrl }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe',
      ipc: (message: WorkerReply) => this.receive(message),
      onExit: (_child, code) => {
        clearTimeout(this.startupTimer);
        const error = new Error(`Concurrency child exited (${code})`);
        this.rejectReady(error);
        for (const pending of this.waiting.values()) { clearTimeout(pending.timer); pending.reject(error); }
        this.waiting.clear();
      },
    });
    // Drain stderr immediately so subprocess output can never fill a pipe and stall work.
    this.stderr = new Response(this.child.stderr).text();
  }
  prepare(batchId: string, items: WorkItem[]) { return this.call({ type: 'prepare', id: crypto.randomUUID(), batchId, items }); }
  release(batchId: string) { return this.call({ type: 'release', id: crypto.randomUUID(), batchId }); }
  private call(command: Exclude<WorkerCommand, { type: 'stop' }>): Promise<WorkerReply> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(command.id); reject(new Error(`Concurrency child timed out during ${command.type}`)); }, 20_000);
      this.waiting.set(command.id, { resolve, reject, timer });
      try { this.child.send(command); }
      catch (error) { clearTimeout(timer); this.waiting.delete(command.id); reject(error); }
    });
  }
  private receive(reply: WorkerReply) {
    if (reply.type === 'ready') { clearTimeout(this.startupTimer); this.resolveReady(reply); return; }
    if (reply.type === 'fatal' && !reply.id) { this.rejectReady(new Error(reply.code)); return; }
    if (!('id' in reply) || !reply.id) return;
    const pending = this.waiting.get(reply.id);
    if (!pending) return;
    clearTimeout(pending.timer); this.waiting.delete(reply.id);
    if (reply.type === 'fatal') pending.reject(new Error(`Concurrency child failed: ${reply.code}`)); else pending.resolve(reply);
  }
  async stop() {
    if (this.child.exitCode === null) {
      const timer = setTimeout(() => this.child.kill(), 5000);
      try { this.child.send({ type: 'stop' }); await this.child.exited; }
      finally { clearTimeout(timer); }
    }
    await this.stderr;
  }
  async kill() { this.child.kill(); await this.child.exited; await this.stderr; }
}
