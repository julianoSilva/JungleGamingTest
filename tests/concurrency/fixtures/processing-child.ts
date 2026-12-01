import { MikroORM } from '@mikro-orm/postgresql';
import { entities } from '../../../src/shared/infrastructure/persistence/entities';
import { ProcessWager } from '../../../src/modules/wagering/application/process-wager';
import { PostgresWagerProcessingStore } from '../../../src/modules/wagering/infrastructure/postgres-wager-processing-store';
import type { WorkerCommand, WorkerReply, WorkItem, WorkResult } from './protocol';

const databaseUrl = process.env.TEST_WORKER_DATABASE_URL;
if (!databaseUrl || !/^\/wager_test_[0-9a-f]{32}$/.test(new URL(databaseUrl).pathname)) {
  throw new Error('Concurrency children require an isolated test database');
}
if (!process.send) throw new Error('Concurrency children require an IPC parent');
const send = (reply: WorkerReply) => process.send!(reply);

// One connection per child makes its PostgreSQL backend PID observable at the start barrier.
// All work still uses the actual domain/use case, mappings, and PostgreSQL adapter.
const orm = await MikroORM.init({ clientUrl: databaseUrl, entities, allowGlobalContext: false, pool: { min: 0, max: 1 } });
const processor = new ProcessWager(new PostgresWagerProcessingStore(orm));
const prepared = new Map<string, WorkItem[]>();
let stopping = false;

process.on('message', (message: WorkerCommand) => {
  void handle(message).catch((error: unknown) => send({ type: 'fatal',
    ...('id' in message ? { id: message.id } : {}), code: safeCode(error) }));
});
process.on('disconnect', () => {
  if (!stopping) void orm.close(true).finally(() => process.exit(0));
});

function safeCode(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : 'UNEXPECTED_ERROR';
}
async function handle(command: WorkerCommand) {
  if (command.type === 'stop') {
    stopping = true; await orm.close(true); process.disconnect?.(); process.exit(0);
  }
  if (command.type === 'prepare') {
    prepared.set(command.batchId, command.items);
    send({ type: 'armed', id: command.id, pid: process.pid, count: command.items.length });
    return;
  }
  const items = prepared.get(command.batchId);
  if (!items) throw new Error('Unknown batch');
  prepared.delete(command.batchId);
  const results = await Promise.all(items.map(async (item): Promise<WorkResult> => {
    try {
      const response = await processor.execute(item.input, item.key, { correlationId: command.batchId });
      if (item.withholdResponse) {
        // A test-only checkpoint after SQL commit, before returning the submission outcome.
        // The parent kills this child here to simulate a lost response, not an SQS acknowledgement.
        send({ type: 'committed', id: command.id, pid: process.pid });
        await new Promise<never>(() => {});
      }
      return { ok: true, response };
    } catch (error) { return { ok: false, code: safeCode(error) }; }
  }));
  send({ type: 'completed', id: command.id, pid: process.pid, results });
}

const [backend] = await orm.em.fork().execute<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');
if (!backend) throw new Error('No PostgreSQL backend');
send({ type: 'ready', pid: process.pid, databasePid: backend.pid });
