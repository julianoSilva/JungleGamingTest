import { SQSClient } from '@aws-sdk/client-sqs';
import { loadEnvironment, type Environment } from '../../../config/environment';

export function createSqsClient(environment: Environment = loadEnvironment()) {
  return new SQSClient({ region: environment.awsRegion,
    ...(environment.sqsEndpoint ? { endpoint: environment.sqsEndpoint } : {}),
    maxAttempts: 2, requestHandler: { connectionTimeout: 2000, requestTimeout: 25_000, throwOnRequestTimeout: true } });
}
