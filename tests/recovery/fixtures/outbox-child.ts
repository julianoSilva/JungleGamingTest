import { SQSClient } from '@aws-sdk/client-sqs';
import { createOrm } from '../../../src/shared/infrastructure/persistence/orm';
import { OutboxPublisher } from '../../../src/modules/wagering/infrastructure/outbox-publisher';

const url = process.env.TEST_WORKER_DATABASE_URL!;
const endpoint = process.env.TEST_SQS_ENDPOINT!;
if (!/^wager_test_[a-f0-9]{32}$/.test(new URL(url).pathname.slice(1)) ||
  !['localhost', '127.0.0.1', '[::1]'].includes(new URL(endpoint).hostname)) throw new Error('Disposable local resources required');
const orm = await createOrm(url);
const sqs = new SQSClient({ endpoint, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, maxAttempts: 1 });
sqs.middlewareStack.add(next => async args => {
  if (process.env.TEST_CRASH_POINT === 'sent') await next(args);
  process.send?.({ type: 'checkpoint' });
  await new Promise(() => {});
  throw new Error('Unreachable');
}, { step: 'initialize', name: 'crashCheckpoint' });
await new OutboxPublisher(orm, sqs, process.env.TEST_EVENTS_QUEUE_URL!).pollOnce();
