import 'reflect-metadata';
import { ConsoleLogger, Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Module } from '@nestjs/common';
import { loadEnvironment } from './config/environment';

// Register the SQS consumer, reference retry worker, and outbox publisher here.
@Module({})
class WorkerModule {}

loadEnvironment();
const app = await NestFactory.createApplicationContext(WorkerModule, {
  logger: new ConsoleLogger({ json: true }),
});
app.enableShutdownHooks();
// Keep this scaffold alive until polling workers own the event loop.
const keepAlive = setInterval(() => {}, 60_000);
process.once('SIGTERM', () => clearInterval(keepAlive));
process.once('SIGINT', () => clearInterval(keepAlive));
Logger.warn('Worker scaffold started; financial processing is not implemented', 'Worker');
