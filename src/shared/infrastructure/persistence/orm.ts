import { MikroORM } from '@mikro-orm/postgresql';
import { loadEnvironment } from '../../../config/environment';
import { entities } from './entities';
import { logger } from '../observability/logger';

// Explicit factory: callers own shutdown and must fork an EntityManager per use case.
// Versioned SQL is authoritative; never run schema update/create in application startup.
export function createOrm(databaseUrl = loadEnvironment().databaseUrl) {
  return MikroORM.init({ clientUrl: databaseUrl, entities, allowGlobalContext: false, pool: { acquireTimeoutMillis: 5000 },
    // Library diagnostics can embed SQL or connection details; retain only safe stage information.
    logger: () => logger.log('debug', 'framework_event', { stage: 'orm' }),
    driverOptions: { log: {
      warn: () => logger.log('warn', 'dependency_check_failed', { stage: 'orm_pool', code: 'STORAGE_UNAVAILABLE' }),
      error: () => logger.log('error', 'processing_failed', { stage: 'orm', code: 'STORAGE_FAILURE' }),
      debug: () => logger.log('debug', 'framework_event', { stage: 'orm' }),
      deprecate: () => logger.log('warn', 'framework_event', { stage: 'orm' }),
    } },
  });
}
