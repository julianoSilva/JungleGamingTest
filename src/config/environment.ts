export interface Environment {
  port: number;
  workerMetricsPort: number;
  databaseUrl: string;
  awsRegion: string;
  sqsEndpoint: string | undefined;
  inputQueueName: string;
  dlqName: string;
  eventsQueueName: string;
}

export function loadEnvironment(env: NodeJS.ProcessEnv = process.env): Environment {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  const parsedDatabaseUrl = new URL(databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(parsedDatabaseUrl.protocol)) {
    throw new Error('DATABASE_URL must use PostgreSQL');
  }
  const port = Number(env.PORT ?? '3000');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  if (env.SQS_ENDPOINT) new URL(env.SQS_ENDPOINT);
  const workerMetricsPort = Number(env.WORKER_METRICS_PORT ?? '3001');
  if (!Number.isInteger(workerMetricsPort) || workerMetricsPort < 0 || workerMetricsPort > 65535) {
    throw new Error('WORKER_METRICS_PORT must be an integer between 0 and 65535');
  }
  return {
    port,
    workerMetricsPort,
    databaseUrl,
    awsRegion: env.AWS_REGION ?? 'us-east-1',
    sqsEndpoint: env.SQS_ENDPOINT,
    inputQueueName: env.SQS_INPUT_QUEUE_NAME ?? 'wager-transactions.fifo',
    dlqName: env.SQS_DLQ_NAME ?? 'wager-transactions-dlq.fifo',
    eventsQueueName: env.SQS_EVENTS_QUEUE_NAME ?? 'wager-events.fifo',
  };
}
