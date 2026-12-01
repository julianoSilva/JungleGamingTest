import { GetQueueUrlCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { MikroORM } from '@mikro-orm/postgresql';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { loadEnvironment } from '../../../config/environment';
import { createOrm } from '../../../shared/infrastructure/persistence/orm';
import { createSqsClient } from '../../../shared/infrastructure/messaging/sqs-client';
import { ProcessWager } from '../application/process-wager';
import { PostgresWagerProcessingStore } from './postgres-wager-processing-store';
import { SqsWagerConsumer } from './sqs-wager-consumer';

export class SqsWorkerRuntime implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly controller = new AbortController();
  private task: Promise<void> | undefined;
  private constructor(private readonly orm: MikroORM, private readonly sqs: SQSClient, private readonly consumer: SqsWagerConsumer) {}
  static async create() {
    const environment = loadEnvironment();
    const orm = await createOrm(environment.databaseUrl); const sqs = createSqsClient(environment);
    try {
      const [input, dlq] = await Promise.all([environment.inputQueueName, environment.dlqName]
        .map((QueueName) => sqs.send(new GetQueueUrlCommand({ QueueName }))));
      if (!input?.QueueUrl || !dlq?.QueueUrl) throw new Error('SQS queues must be provisioned before worker startup');
      const consumer = new SqsWagerConsumer(sqs, new ProcessWager(new PostgresWagerProcessingStore(orm)),
        { inputQueueUrl: input.QueueUrl, dlqUrl: dlq.QueueUrl });
      return new SqsWorkerRuntime(orm, sqs, consumer);
    } catch (error) { sqs.destroy(); await orm.close(true); throw error; }
  }
  onApplicationBootstrap() { this.task = this.consumer.run(this.controller.signal); }
  async onModuleDestroy() {
    this.controller.abort();
    const deadline = setTimeout(() => {
      void this.consumer.releaseInFlight().catch(() => {}).finally(() => {
        this.sqs.destroy(); void this.orm.close(true);
      });
    }, 25_000);
    try { await this.task; }
    finally { clearTimeout(deadline); this.sqs.destroy(); await this.orm.close(true); }
  }
}
