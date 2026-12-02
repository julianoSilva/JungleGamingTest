import { describe, expect, test } from 'bun:test';
import example from '../../infra/sqs/trust.example.json';
import { buildSqsTrust, requireQueueTrust, type Policy } from '../../scripts/lib/sqs-trust';

// Deliberately small decision model for the operators emitted by our generator.
// It is not an AWS IAM emulator: deployment still needs the live AWS checks in SQS_TRUST.md.
function decision(policy: Policy, action: string, context: Record<string, string>) {
  const matches = policy.Statement.filter(statement => {
    if (!statement.Action.some(pattern => pattern === action || pattern === 'sqs:*')) return false;
    const principal = statement.Principal;
    if (principal && principal !== '*' && !('AWS' in principal ? principal.AWS.includes(context['aws:PrincipalArn']!) :
      principal.Service === context.service)) return false;
    return Object.entries(statement.Condition ?? {}).every(([operator, entries]) =>
      Object.entries(entries).every(([key, expected]) => {
        const equal = (Array.isArray(expected) ? expected : [expected]).includes(context[key]!);
        if (['ArnEquals', 'StringEquals', 'Bool'].includes(operator)) return equal;
        if (operator === 'ArnNotEquals') return !equal;
        throw new Error(`Untested condition operator: ${operator}`);
      }));
  });
  return matches.some(statement => statement.Effect === 'Deny') ? 'deny' :
    matches.some(statement => statement.Effect === 'Allow') ? 'allow' : 'implicit-deny';
}
const trust = buildSqsTrust(example);
const context = (role: string, tls = true) => ({ 'aws:PrincipalArn': role, 'aws:SecureTransport': String(tls) });
const queue = (index: number) => trust.queuePolicies[index]!.policy;
const rogue = 'arn:aws:iam::123456789012:role/external-provider';

describe('AUTH-06 deployment queue policy decisions', () => {
  test('only internal producers and deployment may submit input, even against another IAM allow', () => {
    expect(decision(queue(0), 'sqs:SendMessage', context(example.producerRoleArns[0]!))).toBe('allow');
    for (const role of [rogue, example.apiRoleArn, example.workerRoleArn, example.eventsReaderRoleArn]) {
      expect(decision(queue(0), 'sqs:SendMessage', context(role))).toBe('deny');
    }
    expect(decision(queue(0), 'sqs:SendMessage', {})).toBe('deny');
  });
  test('worker can consume input and send DLQ/events but cannot consume output or administer queues', () => {
    expect(decision(queue(0), 'sqs:ReceiveMessage', context(example.workerRoleArn))).toBe('allow');
    for (const index of [1, 2]) {
      expect(decision(queue(index), 'sqs:SendMessage', context(example.workerRoleArn))).toBe('allow');
      expect(decision(queue(index), 'sqs:ReceiveMessage', context(example.workerRoleArn))).toBe('deny');
    }
    for (const action of ['sqs:PurgeQueue', 'sqs:SetQueueAttributes', 'sqs:DeleteQueue', 'sqs:StartMessageMoveTask']) {
      expect(decision(queue(0), action, context(example.workerRoleArn))).toBe('deny');
      expect(decision(queue(0), action, context(example.deploymentRoleArn))).not.toBe('deny');
    }
  });
  test('events reader cannot consume input and API readiness has no financial transport permissions', () => {
    expect(decision(queue(2), 'sqs:ReceiveMessage', context(example.eventsReaderRoleArn))).toBe('allow');
    expect(decision(queue(0), 'sqs:ReceiveMessage', context(example.eventsReaderRoleArn))).toBe('deny');
    for (const item of trust.queuePolicies) {
      expect(decision(item.policy, 'sqs:GetQueueUrl', context(example.apiRoleArn))).toBe('allow');
      expect(decision(item.policy, 'sqs:ReceiveMessage', context(example.apiRoleArn))).toBe('deny');
      expect(decision(item.policy, 'sqs:SendMessage', context(example.apiRoleArn))).toBe('deny');
    }
  });
  test('TLS is mandatory for every role including deployment', () => {
    for (const role of trust.rolePolicies) for (const item of trust.queuePolicies) {
      expect(decision(item.policy, 'sqs:GetQueueUrl', context(role.roleArn, false))).toBe('deny');
    }
  });
  test('native DLQ redrive is limited to the input source; application DLQ routing remains available', () => {
    const service = { service: 'sqs.amazonaws.com', 'aws:SourceArn': trust.queuePolicies[0]!.arn,
      'aws:SourceAccount': example.accountId, 'aws:SecureTransport': 'true' };
    expect(decision(queue(1), 'sqs:SendMessage', service)).toBe('allow');
    expect(decision(queue(1), 'sqs:SendMessage', { ...service, 'aws:SourceArn': trust.queuePolicies[2]!.arn })).toBe('deny');
    expect(trust.redriveAllowPolicy).toEqual({ redrivePermission: 'byQueue', sourceQueueArns: [trust.queuePolicies[0]!.arn] });
  });
  test('identity policies contain exact resources and separate runtime roles', () => {
    const producer = trust.rolePolicies.find(item => item.roleArn === example.producerRoleArns[0])!.policy;
    expect(producer.Statement).toHaveLength(1);
    expect(producer.Statement[0]!.Resource).toBe(trust.queuePolicies[0]!.arn);
    expect(producer.Statement[0]!.Action).toEqual(['sqs:GetQueueUrl', 'sqs:GetQueueAttributes', 'sqs:SendMessage']);
    const api = trust.rolePolicies.find(item => item.roleArn === example.apiRoleArn)!.policy;
    expect(api.Statement.every(item => item.Action.every(action => ['sqs:GetQueueUrl', 'sqs:GetQueueAttributes'].includes(action)))).toBe(true);
    expect(trust.rolePolicies.every(item => item.policy.Statement.every(statement => !statement.Resource.includes('*')))).toBe(true);
  });
  test.each([
    { accountId: '*' }, { region: '*' }, { producerRoleArns: [] }, { producerRoleArns: [rogue, rogue] },
    { producerRoleArns: ['arn:aws:iam::999999999999:role/producer'] },
    { workerRoleArn: 'arn:aws:iam::123456789012:role/*' }, { workerRoleArn: example.apiRoleArn },
    { dlqName: example.inputQueueName }, { inputQueueName: 'standard-queue' }, { unexpected: true },
  ])('rejects unsafe trust configurations %#', change => {
    expect(() => buildSqsTrust({ ...example, ...change })).toThrow();
  });
  test('AWS and remote endpoints cannot use local unprotected queue setup', () => {
    for (const endpoint of [undefined, 'https://sqs.us-east-1.amazonaws.com', 'http://192.168.1.20:4566', 'http://localhost.evil:4566']) {
      expect(() => requireQueueTrust(endpoint, undefined)).toThrow();
    }
    expect(requireQueueTrust('http://127.0.0.1:4566', undefined)).toBeUndefined();
    expect(requireQueueTrust('http://localstack:4566', undefined)).toBeUndefined();
    expect(requireQueueTrust(undefined, example)).toEqual(trust);
  });
});
