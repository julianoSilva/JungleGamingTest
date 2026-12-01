import 'reflect-metadata';
import { MikroORM } from '@mikro-orm/postgresql';
import { SQSClient } from '@aws-sdk/client-sqs';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { entities } from '../../../src/shared/infrastructure/persistence/entities';
import { ProcessWager } from '../../../src/modules/wagering/application/process-wager';
import { PostgresWagerProcessingStore } from '../../../src/modules/wagering/infrastructure/postgres-wager-processing-store';
import { SqsWagerConsumer } from '../../../src/modules/wagering/infrastructure/sqs-wager-consumer';
import { SqsWorkerRuntime } from '../../../src/modules/wagering/infrastructure/sqs-worker-runtime';

const url = process.env.TEST_WORKER_DATABASE_URL; const endpoint = process.env.TEST_SQS_ENDPOINT;
if (!url || !/^\/wager_test_[0-9a-f]{32}$/.test(new URL(url).pathname) || !endpoint ||
  !['localhost', '127.0.0.1', '[::1]'].includes(new URL(endpoint).hostname) || !process.send) throw new Error('Fleet fixture requires isolated local services and IPC');
const orm = await MikroORM.init({ clientUrl: url, entities, allowGlobalContext: false, pool: { min: 0, max: 1 } });
const [backend] = await orm.em.fork().execute<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');
const sqs = new SQSClient({ endpoint, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  maxAttempts: 1, requestHandler: { requestTimeout: 5000 } });
const processor = new ProcessWager(new PostgresWagerProcessingStore(orm));
let finish!: () => void; const hold = new Promise<void>((resolve) => { finish = resolve; }); let held = false;
const consumer = new SqsWagerConsumer(sqs, { execute: async (...args: Parameters<ProcessWager['execute']>) => {
  const result = await processor.execute(...args);
  if (process.env.TEST_HOLD_AFTER_COMMIT === 'true' && !held) { held = true; process.send!({ type: 'committed' }); await hold; }
  return result;
} }, { inputQueueUrl: process.env.TEST_INPUT_QUEUE_URL!, dlqUrl: process.env.TEST_DLQ_URL!, visibilitySeconds: 2,
  waitSeconds: 1, retryMaximumSeconds: 1 });
const runtime = new SqsWorkerRuntime(orm, sqs, consumer, { graceMs: Number(process.env.TEST_SHUTDOWN_GRACE_MS ?? '100'), cleanupMs: 500 });
@Module({ providers: [{ provide: SqsWorkerRuntime, useValue: runtime }] })
class FleetModule {}
const app = await NestFactory.createApplicationContext(FleetModule, { logger: false });
app.enableShutdownHooks();
let stopping = false;
process.on('message', (command: { type: string }) => {
  if (command.type === 'finish') finish();
  if (command.type === 'stop' && !stopping) {
    stopping = true; process.send!({ type: 'stopping' });
    void app.close().then(() => process.exit(0), () => process.exit(1));
  }
});
process.on('disconnect', () => { if (!stopping) { stopping = true; void app.close().finally(() => process.exit(0)); } });
process.send({ type: 'ready', pid: process.pid, databasePid: backend!.pid });
