import { MikroORM } from '@mikro-orm/postgresql';
import { SQSClient } from '@aws-sdk/client-sqs';
import { entities } from '../../../src/shared/infrastructure/persistence/entities';
import { ProcessWager } from '../../../src/modules/wagering/application/process-wager';
import { PostgresWagerProcessingStore } from '../../../src/modules/wagering/infrastructure/postgres-wager-processing-store';
import { SqsWagerConsumer } from '../../../src/modules/wagering/infrastructure/sqs-wager-consumer';

const url = process.env.TEST_WORKER_DATABASE_URL;
const endpoint = process.env.TEST_SQS_ENDPOINT;
if (!url || !/^\/wager_test_[0-9a-f]{32}$/.test(new URL(url).pathname) || !endpoint ||
  !['localhost', '127.0.0.1', '[::1]'].includes(new URL(endpoint).hostname) || !process.send) throw new Error('Test child requires isolated local services and IPC');
const orm = await MikroORM.init({ clientUrl: url, entities, allowGlobalContext: false, pool: { min: 0, max: 1 } });
const sqs = new SQSClient({ endpoint, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  maxAttempts: 1, requestHandler: { requestTimeout: 5000 } });
const processor = new ProcessWager(new PostgresWagerProcessingStore(orm));
const consumer = new SqsWagerConsumer(sqs, { execute: async (...args: Parameters<ProcessWager['execute']>) => {
  const result = await processor.execute(...args);
  if (process.env.TEST_HOLD_AFTER_COMMIT === 'true') {
    process.send!({ type: 'committed' }); await new Promise<never>(() => {});
  }
  return result;
} }, { inputQueueUrl: process.env.TEST_INPUT_QUEUE_URL!, dlqUrl: process.env.TEST_DLQ_URL!, visibilitySeconds: 2, waitSeconds: 1, retryMaximumSeconds: 1 });
process.on('message', () => {
  void consumer.pollOnce().then((result) => process.send!({ type: 'polled', result }))
    .catch(() => process.send!({ type: 'error' }));
});
process.on('disconnect', () => { sqs.destroy(); void orm.close(true).finally(() => process.exit(0)); });
const [backend] = await orm.em.fork().execute<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');
process.send({ type: 'ready', pid: process.pid, databasePid: backend!.pid });
