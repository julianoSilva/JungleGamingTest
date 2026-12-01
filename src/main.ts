import 'reflect-metadata';
import { NestOperationalLogger } from './shared/infrastructure/observability/nest-logger';
import { logger } from './shared/infrastructure/observability/logger';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { loadEnvironment } from './config/environment';
import type { INestApplication } from '@nestjs/common';
import { safeErrorCode } from './shared/infrastructure/observability/logger';

let app: INestApplication | undefined;
try {
  const environment = loadEnvironment();
  app = await NestFactory.create(AppModule, { logger: new NestOperationalLogger('api'), abortOnError: false });
  app.enableShutdownHooks();
  await app.listen(environment.port, '0.0.0.0');
  logger.log('info', 'service_started', { stage: 'http' });
} catch (error) {
  logger.log('error', 'processing_failed', { stage: 'bootstrap', code: safeErrorCode(error) });
  await app?.close().catch(() => logger.log('error', 'processing_failed', { stage: 'bootstrap_cleanup' }));
  process.exitCode = 1;
}
