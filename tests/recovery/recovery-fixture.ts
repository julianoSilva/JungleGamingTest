import { CreateQueueCommand, DeleteQueueCommand, GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import { createTestDatabase } from '../integration/test-database';
import { fixtureProviderClients } from '../auth/provider-fixture';

export async function createRecoveryFixture() {
  const endpoint = process.env.TEST_SQS_ENDPOINT;
  if (!endpoint || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(endpoint).hostname)) {
    throw new Error('TEST_SQS_ENDPOINT must identify local LocalStack');
  }
  const database = await createTestDatabase({ providerGrants: Object.values(fixtureProviderClients) });
  const sqs = new SQSClient({ endpoint, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    maxAttempts: 1, requestHandler: { connectionTimeout: 2000, requestTimeout: 5000 } });
  const urls: string[] = [];
  const dispose = async () => {
    const removed = await Promise.allSettled(urls.map((QueueUrl) => sqs.send(new DeleteQueueCommand({ QueueUrl }))));
    sqs.destroy(); await database.dispose();
    for (const result of removed) if (result.status === 'rejected') throw result.reason;
  };
  try {
    const name = `wager-test-${crypto.randomUUID()}`;
    const dlq = await sqs.send(new CreateQueueCommand({ QueueName: `${name}-dlq.fifo`, Attributes: { FifoQueue: 'true' } }));
    if (!dlq.QueueUrl) throw new Error('No test DLQ URL'); urls.push(dlq.QueueUrl);
    const attributes = await sqs.send(new GetQueueAttributesCommand({ QueueUrl: dlq.QueueUrl, AttributeNames: ['QueueArn'] }));
    const arn = attributes.Attributes?.QueueArn; if (!arn) throw new Error('No test DLQ ARN');
    const input = await sqs.send(new CreateQueueCommand({ QueueName: `${name}.fifo`, Attributes: {
      FifoQueue: 'true', VisibilityTimeout: '2', ReceiveMessageWaitTimeSeconds: '1',
      RedrivePolicy: JSON.stringify({ deadLetterTargetArn: arn, maxReceiveCount: 5 }),
    } }));
    if (!input.QueueUrl) throw new Error('No test input URL'); urls.push(input.QueueUrl);
    const events = await sqs.send(new CreateQueueCommand({ QueueName: `${name}-events.fifo`, Attributes: { FifoQueue: 'true' } }));
    if (!events.QueueUrl) throw new Error('No test events URL'); urls.push(events.QueueUrl);
    return { ...database, sqs, endpoint, inputUrl: input.QueueUrl, dlqUrl: dlq.QueueUrl, eventsUrl: events.QueueUrl, dispose };
  } catch (error) { await dispose(); throw error; }
}
