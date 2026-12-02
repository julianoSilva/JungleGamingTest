import { Controller, Get, Injectable, Module, ServiceUnavailableException } from '@nestjs/common';
import { GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs';
import { Pool } from 'pg';
import { loadEnvironment } from '../config/environment';
import { PublicEndpoint } from '../modules/auth/interfaces/authentication-guard';
import { logger, safeErrorCode } from '../shared/infrastructure/observability/logger';

@Injectable()
class ReadinessService {
  private readonly environment = loadEnvironment();
  private readonly database = new Pool({
    connectionString: this.environment.databaseUrl,
    connectionTimeoutMillis: 2000,
    query_timeout: 2000,
  });
  private readonly sqs = new SQSClient({
    region: this.environment.awsRegion,
    ...(this.environment.sqsEndpoint ? { endpoint: this.environment.sqsEndpoint } : {}),
    maxAttempts: 1,
    requestHandler: { connectionTimeout: 2000, requestTimeout: 3000, throwOnRequestTimeout: true },
  });

  constructor() {
    // pg removes broken idle clients, but requires an error listener on the pool.
    this.database.on('error', error => logger.log('warn', 'dependency_check_failed',
      { stage: 'readiness_pool', code: safeErrorCode(error) }));
  }

  async check() {
    const results = await Promise.allSettled([
      this.database.query('SELECT 1'),
      ...[this.environment.inputQueueName, this.environment.dlqName, this.environment.eventsQueueName]
        .map((QueueName) => this.sqs.send(new GetQueueUrlCommand({ QueueName }))),
    ]);
    const checks = {
      postgres: results[0]?.status === 'fulfilled',
      sqs: results.slice(1).every((result) => result.status === 'fulfilled'),
    };
    if (!checks.postgres || !checks.sqs) {
      logger.log('warn', 'dependency_check_failed', { stage: !checks.postgres ? 'postgres' : 'sqs', code: 'STORAGE_UNAVAILABLE' });
      throw new ServiceUnavailableException({ status: 'not_ready', checks });
    }
    return { status: 'ready', checks };
  }

  async onModuleDestroy() {
    this.sqs.destroy();
    await this.database.end();
  }
}

@Controller('health')
class HealthController {
  constructor(private readonly readiness: ReadinessService) {}

  @Get('live')
  @PublicEndpoint()
  live() { return { status: 'alive' }; }

  @Get('ready')
  @PublicEndpoint()
  ready() { return this.readiness.check(); }
}

@Module({ controllers: [HealthController], providers: [ReadinessService] })
export class HealthModule {}
