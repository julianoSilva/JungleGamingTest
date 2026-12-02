import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { MikroORM, PostgreSqlConnection } from '@mikro-orm/postgresql';
import { AppModule } from '../../src/app.module';
import { loadEnvironment } from '../../src/config/environment';
import { NestOperationalLogger } from '../../src/shared/infrastructure/observability/nest-logger';
import { logContext, logger, safeErrorCode } from '../../src/shared/infrastructure/observability/logger';

if (process.env.STRESS_POOL_DIAGNOSTICS !== '1') throw new Error('Diagnostic fixture requires explicit opt-in');
const environment = loadEnvironment();
const app = await NestFactory.create(AppModule, { logger: new NestOperationalLogger('api'), abortOnError: false });
try {
  const orm = app.get(MikroORM);
  const client = (orm.em.getConnection() as PostgreSqlConnection).getKnex().client;
  const pool = client.pool!;
  const snapshot = () => ({ used: pool.numUsed(), free: pool.numFree(), pendingAcquires: pool.numPendingAcquires(), pendingCreates: pool.numPendingCreates() });
  const acquire = client.acquireConnection.bind(client);
  client.acquireConnection = async () => {
    const start = performance.now();
    try { return await acquire(); }
    catch (error) {
      console.log(JSON.stringify({ event: 'stress_pool_acquire_failed', timestamp: new Date().toISOString(), correlationId: logContext().correlationId,
        errorName: error instanceof Error ? error.name : 'unknown', code: safeErrorCode(error), durationMs: Math.round(performance.now() - start), pool: snapshot() }));
      throw error;
    }
  };
  let previous = '';
  const timer = setInterval(() => { const state = snapshot(); const current = JSON.stringify(state); if (current !== previous) {
    previous = current; console.log(JSON.stringify({ event: 'stress_pool_sample', timestamp: new Date().toISOString(), pool: state }));
  } }, 200); timer.unref();
  app.getHttpServer().once('close', () => clearInterval(timer));
  app.enableShutdownHooks(); await app.listen(environment.port, '0.0.0.0');
  console.log(JSON.stringify({ event: 'stress_pool_config', min: pool.min, max: pool.max, acquireTimeoutMillis: pool.acquireTimeoutMillis }));
  logger.log('info', 'service_started', { stage: 'http' });
} catch (error) { await app.close(); throw error; }
