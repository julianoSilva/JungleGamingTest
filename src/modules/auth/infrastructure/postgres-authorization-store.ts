import { Pool } from 'pg';
import { ApplicationError } from '../../../shared/application/application-error';
import { logger, safeErrorCode } from '../../../shared/infrastructure/observability/logger';
import type { AuthorizationStore, TransactionAccess } from '../application/authorization-service';

/** Independent bounded pool: replay authorization must not wait for a connection in its own financial pool. */
export class PostgresAuthorizationStore implements AuthorizationStore {
  private readonly pool: Pool;
  constructor(databaseUrl: string) {
    this.pool = new Pool({ connectionString: databaseUrl, max: 4, connectionTimeoutMillis: 2000, query_timeout: 2000, statement_timeout: 2000 });
    this.pool.on('error', error => logger.log('warn', 'dependency_check_failed', { stage: 'authorization_pool', code: safeErrorCode(error) }));
  }
  private async query<T extends Record<string, unknown>>(sql: string, parameters: string[]) {
    try { return (await this.pool.query<T>(sql, parameters)).rows; }
    catch (error) {
      logger.log('warn', 'dependency_check_failed', { stage: 'authorization', code: safeErrorCode(error) });
      throw new ApplicationError('STORAGE_UNAVAILABLE', 'Authorization storage is temporarily unavailable');
    }
  }
  async walletGrant(provider: string, wallet: string) {
    return (await this.query('SELECT 1 FROM wagering.provider_wallet_access WHERE provider_id=$1 AND wallet_id=$2', [provider, wallet])).length > 0;
  }
  private async metadata(sql: string, parameters: string[]): Promise<TransactionAccess | null> {
    const row = (await this.query<{ provider_id: string; wallet_id: string }>(sql, parameters))[0];
    return row ? { providerId: row.provider_id, walletId: row.wallet_id } : null;
  }
  transaction(id: string) { return this.metadata('SELECT provider_id,wallet_id FROM wagering.wager_transactions WHERE id=$1', [id]); }
  externalTransaction(provider: string, external: string) { return this.metadata('SELECT provider_id,wallet_id FROM wagering.wager_transactions WHERE provider_id=$1 AND external_transaction_id=$2', [provider, external]); }
  async onModuleDestroy() { await this.pool.end(); }
}
