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
import { logger, withLogContext } from '../../../shared/infrastructure/observability/logger';
import { metrics } from '../../../shared/infrastructure/observability/metrics';
import { MetricsExporter } from '../../../shared/infrastructure/observability/metrics-exporter';
import { WorkerMetricsServer } from '../../../shared/infrastructure/observability/worker-metrics-server';

export class SqsWorkerRuntime implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly controller = new AbortController();
  private task: Promise<void> | undefined;
  private shutdown: Promise<void> | undefined;
  get metricsPort() { return this.metricsServer?.port; }
  constructor(private readonly orm: MikroORM, private readonly sqs: SQSClient, private readonly consumer: SqsWagerConsumer,
    private readonly shutdownOptions: { graceMs?: number; cleanupMs?: number } = {},
    private readonly background?: { references: ReferenceRetryWorker; outbox: OutboxPublisher },
    private readonly metricsServer?: WorkerMetricsServer) {
    for (const duration of [shutdownOptions.graceMs ?? 25_000, shutdownOptions.cleanupMs ?? 5000]) {
      if (!Number.isSafeInteger(duration) || duration < 1 || duration > 60_000) throw new Error('Invalid worker shutdown deadline');
    }
  }
  static async create() {
    const environment = loadEnvironment();
    const orm = await createOrm(environment.databaseUrl); const sqs = createSqsClient(environment);
    let metricsServer: WorkerMetricsServer | undefined;
    try {
      const [input, dlq, events] = await Promise.all([environment.inputQueueName, environment.dlqName, environment.eventsQueueName]
        .map((QueueName) => sqs.send(new GetQueueUrlCommand({ QueueName }))));
      if (!input?.QueueUrl || !dlq?.QueueUrl || !events?.QueueUrl) throw new Error('SQS queues must be provisioned before worker startup');
      const processor = new ProcessWager(new PostgresWagerProcessingStore(orm), undefined, metrics);
      const consumer = new SqsWagerConsumer(sqs, processor,
        { inputQueueUrl: input.QueueUrl, dlqUrl: dlq.QueueUrl });
      metricsServer = new WorkerMetricsServer(new MetricsExporter(environment.databaseUrl));
      await metricsServer.listen(environment.workerMetricsPort);
      return new SqsWorkerRuntime(orm, sqs, consumer, {}, {
        references: new ReferenceRetryWorker(orm, processor), outbox: new OutboxPublisher(orm, sqs, events.QueueUrl),
      }, metricsServer);
    } catch (error) { await metricsServer?.close(); sqs.destroy(); await orm.close(true); throw error; }
  }
  onApplicationBootstrap() {
    this.task ??= withLogContext({ service: 'worker' }, () => Promise.all([this.consumer.run(this.controller.signal),
      ...(this.background ? [runWorkerLoop('reference_retry', () => this.background!.references.pollOnce(), this.controller.signal),
        runWorkerLoop('outbox_publisher', async () => await this.background!.outbox.pollOnce() !== 'idle', this.controller.signal)] : []),
    ])).then(() => {});
  }
  onModuleDestroy() { this.shutdown ??= withLogContext({ service: 'worker' }, () => this.stop()); return this.shutdown; }
  private async stop() {
    logger.log('info', 'worker_shutdown', { phase: 'begin' });
    this.controller.abort();
    const metricsClosed = this.metricsServer?.close().catch(() => logger.log('warn', 'worker_shutdown', { phase: 'metrics_close', status: 'failed' })) ?? Promise.resolve();
    const grace = this.shutdownOptions.graceMs ?? 25_000;
    const cleanup = this.shutdownOptions.cleanupMs ?? 5000;
    if (!await this.within(this.task ?? Promise.resolve(), grace, 'drain')) {
      logger.log('warn', 'worker_shutdown', { phase: 'forced' });
      await this.within(this.consumer.releaseInFlight(), cleanup, 'release');
    }
    this.sqs.destroy();
    await this.within(Promise.all([this.orm.close(true), metricsClosed]), cleanup, 'database_close');
    logger.log('info', 'worker_shutdown', { phase: 'end' });
  }
  private async within(task: Promise<unknown>, milliseconds: number, phase: string): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        task.then(() => true, () => { logger.log('warn', 'worker_shutdown', { phase, status: 'failed' }); return false; }),
        new Promise<false>((resolve) => { timer = setTimeout(() => {
          logger.log('warn', 'worker_shutdown', { phase, status: 'timeout' }); resolve(false);
        }, milliseconds); }),
      ]);
    } finally { clearTimeout(timer); }
  }
}
