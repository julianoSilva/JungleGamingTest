import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Counter, Histogram } from '@prometheus-io/client';
import { AppModule } from '../../../src/app.module';
import { NestOperationalLogger } from '../../../src/shared/infrastructure/observability/nest-logger';
import { metrics } from '../../../src/shared/infrastructure/observability/metrics';
import { MetricsExporter } from '../../../src/shared/infrastructure/observability/metrics-exporter';
import { SqsWorkerRuntime } from '../../../src/modules/wagering/infrastructure/sqs-worker-runtime';
import { withLogContext } from '../../../src/shared/infrastructure/observability/logger';

const url = process.env.DATABASE_URL;
if (!url || !/^\/wager_test_[a-f0-9]{32}$/.test(new URL(url).pathname) || !process.send) throw new Error('Disposable database and IPC required');
// Forward the actual serialized logger output without retaining noisy child stdout.
console.log = line => process.send!({ type: 'log', line: String(line) });
const worker = process.env.TEST_OPERATIONAL_ROLE === 'worker' ? await withLogContext({ service: 'worker' }, () => SqsWorkerRuntime.create()) : undefined;
const app = worker ? undefined : await NestFactory.create(AppModule, { logger: new NestOperationalLogger('api'), abortOnError: false });
if (worker) worker.onApplicationBootstrap(); else await app!.listen(0, '127.0.0.1');
process.on('message', (message: { type: string }) => {
  void (async () => {
    if (message.type === 'break_observability') {
      for (const descriptor of await metrics.registry.getMetricsAsJSON()) {
        const metric = metrics.registry.getSingleMetric(descriptor.name);
        const fail = () => { throw new Error('test instrumentation outage'); };
        if (metric instanceof Counter) metric.inc = fail;
        if (metric instanceof Histogram) metric.observe = fail;
      }
      if (app) app.get(MetricsExporter).scrape = async () => { throw new Error('test exporter outage'); };
      console.log = () => { throw new Error('test log outage'); };
      console.error = () => { throw new Error('test fallback outage'); };
      process.send!({ type: 'broken' });
    } else if (message.type === 'stop') {
      if (worker) await worker.onModuleDestroy(); else await app!.close(); process.exit(0);
    }
  })().catch(() => process.exit(1));
});
process.send({ type: 'ready', base: worker ? `http://127.0.0.1:${worker.metricsPort}` : await app!.getUrl() });
