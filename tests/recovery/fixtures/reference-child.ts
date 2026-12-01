import { MikroORM } from '@mikro-orm/postgresql';
import { entities } from '../../../src/shared/infrastructure/persistence/entities';
import { ProcessWager } from '../../../src/modules/wagering/application/process-wager';
import { PostgresWagerProcessingStore } from '../../../src/modules/wagering/infrastructure/postgres-wager-processing-store';
import { ReferenceRetryWorker } from '../../../src/modules/wagering/infrastructure/reference-retry-worker';

const url = process.env.TEST_WORKER_DATABASE_URL;
if (!url || !/^\/wager_test_[a-f0-9]{32}$/.test(new URL(url).pathname) || !process.send) throw new Error('Disposable database and IPC required');
const orm = await MikroORM.init({ clientUrl: url, entities, allowGlobalContext: false, pool: { min: 0, max: 1 } });
const worker = new ReferenceRetryWorker(orm, new ProcessWager(new PostgresWagerProcessingStore(orm)));
const [backend] = await orm.em.fork().execute<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');
if (process.env.TEST_CRASH_POINT === 'before commit') orm.em.getEventManager().registerSubscriber({
  async beforeTransactionCommit() { process.send!({ type: 'beforeCommit' }); await new Promise(() => {}); },
});
process.on('message', () => {
  void worker.pollOnce().then(async result => {
    process.send!({ type: 'completed', result }); await new Promise(() => {});
  }).catch(error => { console.error(error); process.exit(1); });
});
process.send({ type: 'ready', databasePid: backend!.pid });
