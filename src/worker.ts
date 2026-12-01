import 'reflect-metadata';
import { ConsoleLogger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Module } from '@nestjs/common';
import { SqsWorkerRuntime } from './modules/wagering/infrastructure/sqs-worker-runtime';

// One runtime hosts SQS intake, reference retries, and leased outbox publication.
@Module({ providers: [{ provide: SqsWorkerRuntime, useFactory: () => SqsWorkerRuntime.create() }] })
class WorkerModule {}

const app = await NestFactory.createApplicationContext(WorkerModule, {
  logger: new ConsoleLogger({ json: true }),
});
app.enableShutdownHooks();
