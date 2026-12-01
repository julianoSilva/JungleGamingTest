import { MikroORM } from '@mikro-orm/postgresql';
import { loadEnvironment } from '../../../config/environment';
import { entities } from './entities';

// Explicit factory: callers own shutdown and must fork an EntityManager per use case.
// Versioned SQL is authoritative; never run schema update/create in application startup.
export function createOrm(databaseUrl = loadEnvironment().databaseUrl) {
  return MikroORM.init({ clientUrl: databaseUrl, entities, allowGlobalContext: false, pool: { acquireTimeoutMillis: 5000 } });
}
