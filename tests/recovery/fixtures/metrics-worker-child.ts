import { SqsWorkerRuntime } from '../../../src/modules/wagering/infrastructure/sqs-worker-runtime';

const url = process.env.DATABASE_URL;
const endpoint = process.env.SQS_ENDPOINT;
if (!url || !/^\/wager_test_[a-f0-9]{32}$/.test(new URL(url).pathname) || !endpoint ||
  !['localhost', '127.0.0.1', '[::1]'].includes(new URL(endpoint).hostname) || !process.send) throw new Error('Disposable local resources and IPC required');
const runtime = await SqsWorkerRuntime.create(); runtime.onApplicationBootstrap();
process.on('message', () => { void runtime.onModuleDestroy().then(() => process.exit(0)); });
process.on('disconnect', () => { void runtime.onModuleDestroy().then(() => process.exit(0)); });
process.send({ type: 'ready', port: runtime.metricsPort });
