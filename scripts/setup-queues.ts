import { CreateQueueCommand, GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import { loadEnvironment } from '../src/config/environment';

const environment = loadEnvironment();
const sqs = new SQSClient({
  region: environment.awsRegion,
  ...(environment.sqsEndpoint ? { endpoint: environment.sqsEndpoint } : {}),
});
try {
  const dlq = await sqs.send(new CreateQueueCommand({
    QueueName: environment.dlqName,
    Attributes: { FifoQueue: 'true', MessageRetentionPeriod: '1209600' },
  }));
  if (!dlq.QueueUrl) throw new Error('SQS did not return the DLQ URL');
  const attributes = await sqs.send(new GetQueueAttributesCommand({
    QueueUrl: dlq.QueueUrl, AttributeNames: ['QueueArn'],
  }));
  const arn = attributes.Attributes?.QueueArn;
  if (!arn) throw new Error('SQS did not return the DLQ ARN');
  await sqs.send(new CreateQueueCommand({
    QueueName: environment.inputQueueName,
    Attributes: {
      FifoQueue: 'true',
      VisibilityTimeout: '30',
      ReceiveMessageWaitTimeSeconds: '20',
      RedrivePolicy: JSON.stringify({ deadLetterTargetArn: arn, maxReceiveCount: 5 }),
    },
  }));
  await sqs.send(new CreateQueueCommand({
    QueueName: environment.eventsQueueName,
    Attributes: { FifoQueue: 'true', ReceiveMessageWaitTimeSeconds: '20' },
  }));
  console.log('Input, DLQ, and integration-event queues are ready');
} finally {
  sqs.destroy();
}
