/** Deployment-time policy generation. Runtime credentials remain in the AWS SDK default chain. */
export interface SqsTrustConfig {
  accountId: string;
  region: string;
  inputQueueName: string;
  dlqName: string;
  eventsQueueName: string;
  producerRoleArns: string[];
  workerRoleArn: string;
  apiRoleArn: string;
  eventsReaderRoleArn: string;
  deploymentRoleArn: string;
}
type Statement = {
  Sid: string; Effect: 'Allow' | 'Deny'; Action: string[]; Resource: string;
  Principal?: '*' | { AWS: string[] } | { Service: string };
  Condition?: Record<string, Record<string, string | string[]>>;
};
export interface Policy { Version: '2012-10-17'; Statement: Statement[] }
const receive = ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:ChangeMessageVisibility'];
const inspect = ['sqs:GetQueueUrl', 'sqs:GetQueueAttributes'];
const administer = ['sqs:CreateQueue', 'sqs:DeleteQueue', 'sqs:SetQueueAttributes', 'sqs:AddPermission',
  'sqs:RemovePermission', 'sqs:PurgeQueue', 'sqs:TagQueue', 'sqs:UntagQueue',
  'sqs:StartMessageMoveTask', 'sqs:CancelMessageMoveTask'];
const policy = (Statement: Statement[]): Policy => ({ Version: '2012-10-17', Statement });

export function buildSqsTrust(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid SQS trust configuration');
  const config = value as SqsTrustConfig;
  const fields = ['accountId', 'region', 'inputQueueName', 'dlqName', 'eventsQueueName', 'producerRoleArns',
    'workerRoleArn', 'apiRoleArn', 'eventsReaderRoleArn', 'deploymentRoleArn'];
  if (Object.keys(config).some(key => !fields.includes(key)) || typeof config.accountId !== 'string' || !/^\d{12}$/.test(config.accountId) ||
      typeof config.region !== 'string' || !/^[a-z]{2}-[a-z]+-\d$/.test(config.region)) throw new Error('Invalid AWS account or region');
  const names = [config.inputQueueName, config.dlqName, config.eventsQueueName];
  if (names.some(name => typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,75}\.fifo$/.test(name)) || new Set(names).size !== 3) {
    throw new Error('Three distinct FIFO queue names are required');
  }
  if (!Array.isArray(config.producerRoleArns) || !config.producerRoleArns.length || config.producerRoleArns.length > 10) {
    throw new Error('One to ten trusted producer roles are required');
  }
  const roles = [...config.producerRoleArns, config.workerRoleArn, config.apiRoleArn, config.eventsReaderRoleArn, config.deploymentRoleArn];
  const rolePattern = new RegExp(`^arn:aws:iam::${config.accountId}:role/[A-Za-z0-9_+=,.@/-]+$`);
  if (roles.some(role => typeof role !== 'string' || !rolePattern.test(role)) || new Set(roles).size !== roles.length) {
    throw new Error('Distinct same-account IAM role ARNs are required; wildcards and sessions are not accepted');
  }
  const arns = names.map(name => `arn:aws:sqs:${config.region}:${config.accountId}:${name}`) as [string, string, string];
  const [input, dlq, events] = arns;
  const assignments = [
    { arn: input, senders: config.producerRoleArns, readers: [config.workerRoleArn] },
    { arn: dlq, senders: [config.workerRoleArn], readers: [] },
    { arn: events, senders: [config.workerRoleArn], readers: [config.eventsReaderRoleArn] },
  ];
  const queuePolicies = assignments.map(({ arn, senders, readers }) => {
    const producers = [...senders, config.deploymentRoleArn];
    const consumers = [...readers, config.deploymentRoleArn];
    const inspectors = [...new Set([...senders, ...readers, config.workerRoleArn, config.apiRoleArn, config.deploymentRoleArn])];
    const statements: Statement[] = [
      { Sid: 'RequireTLS', Effect: 'Deny', Principal: '*', Action: ['sqs:*'], Resource: arn,
        Condition: { Bool: { 'aws:SecureTransport': 'false' } } },
      { Sid: 'TrustedSendersOnly', Effect: 'Deny', Principal: '*', Action: ['sqs:SendMessage'], Resource: arn,
        Condition: { ArnNotEquals: { 'aws:PrincipalArn': producers, ...(arn === dlq ? { 'aws:SourceArn': input } : {}) } } },
      { Sid: 'TrustedConsumersOnly', Effect: 'Deny', Principal: '*', Action: receive, Resource: arn,
        Condition: { ArnNotEquals: { 'aws:PrincipalArn': consumers } } },
      { Sid: 'DeploymentAdministrationOnly', Effect: 'Deny', Principal: '*', Action: administer, Resource: arn,
        Condition: { ArnNotEquals: { 'aws:PrincipalArn': config.deploymentRoleArn } } },
      { Sid: 'AllowSend', Effect: 'Allow', Principal: { AWS: producers }, Action: ['sqs:SendMessage'], Resource: arn },
      { Sid: 'AllowConsume', Effect: 'Allow', Principal: { AWS: consumers }, Action: receive, Resource: arn },
      { Sid: 'AllowInspect', Effect: 'Allow', Principal: { AWS: inspectors }, Action: inspect, Resource: arn },
    ];
    if (arn === dlq) statements.push({ Sid: 'AllowSourceRedrive', Effect: 'Allow', Principal: { Service: 'sqs.amazonaws.com' },
      Action: ['sqs:SendMessage'], Resource: arn,
      Condition: { ArnEquals: { 'aws:SourceArn': input }, StringEquals: { 'aws:SourceAccount': config.accountId } } });
    return { queueName: names[arns.indexOf(arn)]!, arn, policy: policy(statements) };
  });
  const grant = (Resource: string, Action: string[]): Statement => ({ Sid: `Queue${arns.indexOf(Resource)}`, Effect: 'Allow', Resource, Action });
  const rolePolicies = [
    ...config.producerRoleArns.map(roleArn => ({ roleArn, policy: policy([grant(input, [...inspect, 'sqs:SendMessage'])]) })),
    { roleArn: config.workerRoleArn, policy: policy([grant(input, [...inspect, ...receive]),
      grant(dlq, [...inspect, 'sqs:SendMessage']), grant(events, [...inspect, 'sqs:SendMessage'])]) },
    { roleArn: config.apiRoleArn, policy: policy(arns.map(arn => grant(arn, inspect))) },
    { roleArn: config.eventsReaderRoleArn, policy: policy([grant(events, [...inspect, ...receive])]) },
    { roleArn: config.deploymentRoleArn, policy: policy(arns.map(arn => grant(arn, [...administer, ...inspect, ...receive, 'sqs:SendMessage']))) },
  ];
  return { queuePolicies, rolePolicies,
    redriveAllowPolicy: { redrivePermission: 'byQueue', sourceQueueArns: [input] } };
}

/** No config is allowed only for an explicit, private local emulator endpoint. */
export function requireQueueTrust(endpoint: string | undefined, trust: unknown | undefined) {
  if (trust !== undefined) return buildSqsTrust(trust);
  if (endpoint) {
    const url = new URL(endpoint);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
        ['localhost', '127.0.0.1', '[::1]', 'localstack'].includes(url.hostname)) return undefined;
  }
  throw new Error('AWS queue setup requires SQS_TRUST_CONFIG; only an explicit local emulator may omit IAM policies');
}
