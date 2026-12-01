import { GetQueueUrlCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { MikroORM } from '@mikro-orm/postgresql';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { loadEnvironment } from '../../../config/environment';
import { createOrm } from '../../../shared/infrastructure/persistence/orm';
import { createSqsClient } from '../../../shared/infrastructure/messaging/sqs-client';
import { ProcessWager } from '../application/process-wager';
import { PostgresWagerProcessingStore } from './postgres-wager-processing-store';
import { SqsWagerConsumer } from './sqs-wager-consumer';
import { ReferenceRetryWorker } from './reference-retry-worker';
import { OutboxPublisher } from './outbox-publisher';
import { runWorkerLoop } from '../../../shared/infrastructure/worker-loop';

export class SqsWorkerRuntime implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly controller = new AbortController();
  private task: Promise<void> | undefined;
  private shutdown: Promise<void> | undefined;
  constructor(private readonly orm: MikroORM, private readonly sqs: SQSClient, private readonly consumer: SqsWagerConsumer,
    private readonly shutdownOptions: { graceMs?: number; cleanupMs?: number } = {},
    private readonly background?: { references: ReferenceRetryWorker; outbox: OutboxPublisher }) {
    for (const duration of [shutdownOptions.graceMs ?? 25_000, shutdownOptions.cleanupMs ?? 5000]) {
      if (!Number.isSafeInteger(duration) || duration < 1 || duration > 60_000) throw new Error('Invalid worker shutdown deadline');
    }
  }
  static async create() {
    const environment = loadEnvironment();
    const orm = await createOrm(environment.databaseUrl); const sqs = createSqsClient(environment);
    try {
      const [input, dlq, events] = await Promise.all([environment.inputQueueName, environment.dlqName, environment.eventsQueueName]
        .map((QueueName) => sqs.send(new GetQueueUrlCommand({ QueueName }))));
      if (!input?.QueueUrl || !dlq?.QueueUrl || !events?.QueueUrl) throw new Error('SQS queues must be provisioned before worker startup');
      const processor = new ProcessWager(new PostgresWagerProcessingStore(orm));
      const consumer = new SqsWagerConsumer(sqs, processor,
        { inputQueueUrl: input.QueueUrl, dlqUrl: dlq.QueueUrl });
      return new SqsWorkerRuntime(orm, sqs, consumer, {}, {
        references: new ReferenceRetryWorker(orm, processor), outbox: new OutboxPublisher(orm, sqs, events.QueueUrl),
      });
    } catch (error) { sqs.destroy(); await orm.close(true); throw error; }
  }
  onApplicationBootstrap() {
    this.task ??= Promise.all([this.consumer.run(this.controller.signal),
      ...(this.background ? [runWorkerLoop('reference_retry', () => this.background!.references.pollOnce(), this.controller.signal),
        runWorkerLoop('outbox_publisher', async () => await this.background!.outbox.pollOnce() !== 'idle', this.controller.signal)] : []),
    ]).then(() => {});
  }
  onModuleDestroy() { this.shutdown ??= this.stop(); return this.shutdown; }
  private async stop() {
    this.controller.abort();
    const grace = this.shutdownOptions.graceMs ?? 25_000;
    const cleanup = this.shutdownOptions.cleanupMs ?? 5000;
    if (!await this.within(this.task ?? Promise.resolve(), grace, 'drain')) {
      console.warn(JSON.stringify({ event: 'sqs_forced_shutdown' }));
      await this.within(this.consumer.releaseInFlight(), cleanup, 'release');
    }
    this.sqs.destroy();
    await this.within(this.orm.close(true), cleanup, 'database_close');
  }
  private async within(task: Promise<unknown>, milliseconds: number, phase: string): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        task.then(() => true, () => { console.warn(JSON.stringify({ event: 'sqs_shutdown_failure', phase })); return false; }),
        new Promise<false>((resolve) => { timer = setTimeout(() => {
          console.warn(JSON.stringify({ event: 'sqs_shutdown_timeout', phase })); resolve(false);
        }, milliseconds); }),
      ]);
    } finally { clearTimeout(timer); }
  }
}
