import { CreateQueueCommand, GetQueueAttributesCommand, GetQueueUrlCommand, SetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import { loadEnvironment } from '../src/config/environment';
import { requireQueueTrust } from './lib/sqs-trust';

const environment = loadEnvironment();
// Validate before any broker mutation. Never silently provision an unrestricted AWS queue.
const trust = requireQueueTrust(environment.sqsEndpoint,
  process.env.SQS_TRUST_CONFIG ? await Bun.file(process.env.SQS_TRUST_CONFIG).json() : undefined);
if (trust && trust.queuePolicies.some((queue, index) => !queue.arn.startsWith(`arn:aws:sqs:${environment.awsRegion}:`) ||
  [environment.inputQueueName, environment.dlqName, environment.eventsQueueName][index] !== queue.queueName)) {
  throw new Error('SQS trust configuration must match the environment queue names and region');
}
const securedAttributes = (name: string) => trust ? {
  Policy: JSON.stringify(trust.queuePolicies.find(queue => queue.queueName === name)!.policy),
  SqsManagedSseEnabled: 'true',
} : {};
const sqs = new SQSClient({
  region: environment.awsRegion,
  ...(environment.sqsEndpoint ? { endpoint: environment.sqsEndpoint } : {}),
});
async function ensureQueue(QueueName: string, Attributes: Record<string, string>) {
  let QueueUrl: string | undefined;
  try { QueueUrl = (await sqs.send(new GetQueueUrlCommand({ QueueName }))).QueueUrl; }
  catch (error) {
    if (!(error instanceof Error) || !['QueueDoesNotExist', 'AWS.SimpleQueueService.NonExistentQueue'].includes(error.name)) throw error;
  }
  if (!QueueUrl) return sqs.send(new CreateQueueCommand({ QueueName, Attributes }));
  if (trust) {
    const actual = await sqs.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['QueueArn'] }));
    if (actual.Attributes?.QueueArn !== trust.queuePolicies.find(queue => queue.queueName === QueueName)!.arn) {
      throw new Error('Existing queue ARN does not match reviewed trust configuration');
    }
  }
  const { FifoQueue: _, ...mutable } = Attributes;
  await sqs.send(new SetQueueAttributesCommand({ QueueUrl, Attributes: mutable }));
  return { QueueUrl };
}
try {
  const dlq = await ensureQueue(environment.dlqName,
    { FifoQueue: 'true', MessageRetentionPeriod: '1209600', ...securedAttributes(environment.dlqName) });
  if (!dlq.QueueUrl) throw new Error('SQS did not return the DLQ URL');
  const attributes = await sqs.send(new GetQueueAttributesCommand({
    QueueUrl: dlq.QueueUrl, AttributeNames: ['QueueArn'],
  }));
  const arn = attributes.Attributes?.QueueArn;
  if (!arn) throw new Error('SQS did not return the DLQ ARN');
  await ensureQueue(environment.inputQueueName, {
    FifoQueue: 'true',
    VisibilityTimeout: '30',
    ReceiveMessageWaitTimeSeconds: '20',
    RedrivePolicy: JSON.stringify({ deadLetterTargetArn: arn, maxReceiveCount: 5 }),
    ...securedAttributes(environment.inputQueueName),
  });
  await ensureQueue(environment.eventsQueueName,
    { FifoQueue: 'true', ReceiveMessageWaitTimeSeconds: '20', ...securedAttributes(environment.eventsQueueName) });
  // Restrict native redrive even in local transport acceptance. Custom malformed-message
  // routing remains a worker SendMessage to the DLQ, covered by its separate role policy.
  const inputPolicy = trust?.queuePolicies.find(queue => queue.queueName === environment.inputQueueName);
  const sourceArn = inputPolicy?.arn ?? arn.replace(`:${environment.dlqName}`, `:${environment.inputQueueName}`);
  await sqs.send(new SetQueueAttributesCommand({ QueueUrl: dlq.QueueUrl, Attributes: {
    RedriveAllowPolicy: JSON.stringify({ redrivePermission: 'byQueue', sourceQueueArns: [sourceArn] }),
  } }));
  if (!trust) console.log('Local emulator only: IAM authorization is not verified by this setup');
  console.log('Input, DLQ, and integration-event queues are ready');
} finally {
  sqs.destroy();
}
