import 'reflect-metadata';
import { NestOperationalLogger } from './shared/infrastructure/observability/nest-logger';
import { logger, safeErrorCode, withLogContext } from './shared/infrastructure/observability/logger';
import { NestFactory } from '@nestjs/core';
import { Module } from '@nestjs/common';
import { SqsWorkerRuntime } from './modules/wagering/infrastructure/sqs-worker-runtime';

// One runtime hosts SQS intake, reference retries, and leased outbox publication.
@Module({ providers: [{ provide: SqsWorkerRuntime, useFactory: () => SqsWorkerRuntime.create() }] })
class WorkerModule {}

await withLogContext({ service: 'worker' }, async () => {
  try {
    const app = await NestFactory.createApplicationContext(WorkerModule, {
      logger: new NestOperationalLogger('worker'), abortOnError: false,
    });
    app.enableShutdownHooks();
    logger.log('info', 'service_started', { stage: 'runtime' });
  } catch (error) {
    logger.log('error', 'processing_failed', { stage: 'bootstrap', code: safeErrorCode(error) });
    process.exitCode = 1;
  }
});
