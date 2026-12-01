import { fileURLToPath } from 'node:url';
import type { createRecoveryFixture } from './recovery-fixture';

interface Reply { type: string; pid?: number; databasePid?: number; result?: string }
export class RecoveryProcess {
  readonly child: Bun.Subprocess<'ignore', 'ignore', 'pipe'>;
  private readonly buffered: Reply[] = [];
  private readonly pending = new Map<string, { resolve: (reply: Reply) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly stderr: Promise<string>;
  constructor(fixture: Awaited<ReturnType<typeof createRecoveryFixture>>, holdAfterCommit = false,
    options: { continuous?: boolean; graceMs?: number } = {}) {
    const fixtureFile = options.continuous ? './fixtures/fleet-child.ts' : './fixtures/sqs-child.ts';
    this.child = Bun.spawn([process.execPath, fileURLToPath(new URL(fixtureFile, import.meta.url))], {
      env: { ...process.env, TEST_WORKER_DATABASE_URL: fixture.url, TEST_SQS_ENDPOINT: fixture.endpoint,
        TEST_INPUT_QUEUE_URL: fixture.inputUrl, TEST_DLQ_URL: fixture.dlqUrl, TEST_HOLD_AFTER_COMMIT: String(holdAfterCommit),
        TEST_SHUTDOWN_GRACE_MS: String(options.graceMs ?? 100) },
      stdin: 'ignore', stdout: 'ignore', stderr: 'pipe',
      ipc: (reply: Reply) => {
        const pending = this.pending.get(reply.type);
        if (!pending) { this.buffered.push(reply); return; }
        clearTimeout(pending.timer); this.pending.delete(reply.type); pending.resolve(reply);
      },
      onExit: () => {
        for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('Recovery child exited')); }
        this.pending.clear();
      },
    });
    this.stderr = new Response(this.child.stderr).text();
  }
  poll() { this.child.send({ type: 'poll' }); }
  finish() { this.child.send({ type: 'finish' }); }
  beginStop() { this.child.send({ type: 'stop' }); }
  async stopped() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const code = await Promise.race([this.child.exited,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Fleet shutdown exceeded its test deadline')), 5000); })]);
      if (code !== 0) throw new Error(`Fleet child shutdown exit code ${code}`);
      await this.stderr;
    } finally { clearTimeout(timer); }
  }
  async stop() { if (this.child.exitCode === null) this.beginStop(); await this.stopped(); }
  waitFor(type: string): Promise<Reply> {
    const index = this.buffered.findIndex((reply) => reply.type === type);
    if (index >= 0) return Promise.resolve(this.buffered.splice(index, 1)[0]!);
    if (this.child.exitCode !== null) return Promise.reject(new Error('Recovery child already exited'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(type); reject(new Error(`Recovery child timed out: ${type}`)); }, 15_000);
      this.pending.set(type, { resolve, reject, timer });
    });
  }
  async kill() { if (this.child.exitCode === null) this.child.kill(); await this.child.exited; await this.stderr; }
}
