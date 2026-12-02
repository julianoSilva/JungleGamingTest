import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { GetQueueAttributesCommand, GetQueueUrlCommand, DeleteQueueCommand, SQSClient } from '@aws-sdk/client-sqs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unlink } from 'node:fs/promises';
import example from '../../infra/sqs/trust.example.json';
import { buildSqsTrust } from '../../scripts/lib/sqs-trust';

describe.skipIf(!process.env.TEST_SQS_ENDPOINT)('AUTH-06 queue provisioning against local transport', () => {
  const endpoint = process.env.TEST_SQS_ENDPOINT!;
  let sqs: SQSClient;
  beforeAll(() => {
    const local = new URL(endpoint);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(local.hostname)) throw new Error('Local transport required');
    sqs = new SQSClient({ endpoint, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, maxAttempts: 1 });
  });
  let names: string[] = [];
  let configFile: string | undefined;
  afterAll(() => sqs?.destroy());
  afterEach(async () => {
    for (const QueueName of names) {
      const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName }));
      await sqs.send(new DeleteQueueCommand({ QueueUrl }));
    }
    names = [];
    if (configFile) { await unlink(configFile); configFile = undefined; }
  });
  test.each([false, true])('fresh and repeated setup preserve DLQ restrictions; reviewed policy config = %s', async secured => {
    const prefix = `wager-trust-${crypto.randomUUID()}`;
    names = [`${prefix}.fifo`, `${prefix}-dlq.fifo`, `${prefix}-events.fifo`];
    const config = { ...example, accountId: '000000000000', inputQueueName: names[0]!, dlqName: names[1]!, eventsQueueName: names[2]!,
      producerRoleArns: example.producerRoleArns.map(role => role.replace(example.accountId, '000000000000')),
      workerRoleArn: example.workerRoleArn.replace(example.accountId, '000000000000'),
      apiRoleArn: example.apiRoleArn.replace(example.accountId, '000000000000'),
      eventsReaderRoleArn: example.eventsReaderRoleArn.replace(example.accountId, '000000000000'),
      deploymentRoleArn: example.deploymentRoleArn.replace(example.accountId, '000000000000') };
    if (secured) {
      configFile = join(tmpdir(), `${prefix}.json`);
      await Bun.write(configFile, JSON.stringify(config));
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const child = Bun.spawn([process.execPath, 'scripts/setup-queues.ts'], {
        env: { ...process.env, DATABASE_URL: 'postgresql://unused:unused@localhost/wagering',
          SQS_ENDPOINT: endpoint, SQS_TRUST_CONFIG: configFile ?? '', AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test',
          SQS_INPUT_QUEUE_NAME: names[0]!, SQS_DLQ_NAME: names[1]!, SQS_EVENTS_QUEUE_NAME: names[2]! },
        stdout: 'pipe', stderr: 'pipe',
      });
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
      expect(stdout.includes('IAM authorization is not verified')).toBe(!secured);
    }
    const queues = await Promise.all(names.map(async QueueName => {
      const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName }));
      return sqs.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['QueueArn', 'RedriveAllowPolicy', 'RedrivePolicy', 'Policy', 'SqsManagedSseEnabled'] }));
    }));
    expect(JSON.parse(queues[1]!.Attributes!.RedriveAllowPolicy!)).toEqual({ redrivePermission: 'byQueue',
      sourceQueueArns: [queues[0]!.Attributes!.QueueArn] });
    expect(JSON.parse(queues[0]!.Attributes!.RedrivePolicy!).deadLetterTargetArn).toBe(queues[1]!.Attributes!.QueueArn);
    if (secured) {
      const expected = buildSqsTrust(config);
      for (let index = 0; index < 3; index++) {
        expect(JSON.parse(queues[index]!.Attributes!.Policy!)).toEqual(expected.queuePolicies[index]!.policy);
        expect(queues[index]!.Attributes!.SqsManagedSseEnabled).toBe('true');
      }
    }
  }, 20_000);
});
