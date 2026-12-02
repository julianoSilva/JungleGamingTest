import type { MikroORM } from '@mikro-orm/postgresql';
import { throwStorageError } from '../../../shared/infrastructure/persistence/database-errors';
import type { WalletReconciliationReader, WalletReconciliationSnapshot } from '../application/wallet-reconciliation-reader';

export class PostgresWalletReconciliationReader implements WalletReconciliationReader {
  constructor(private readonly orm: MikroORM) {}

  async read(walletId: string): Promise<WalletReconciliationSnapshot | null> {
    try {
      return await this.orm.em.fork().transactional(async em => {
        await em.execute('SET TRANSACTION READ ONLY');
        await em.execute("SET LOCAL statement_timeout='5s'");
        // Wallet, count and sum share a single MVCC statement snapshot. No financial write locks.
        // PostgreSQL numeric, rather than the bounded wallet Money input type, handles diagnostic sums.
        const rows = await em.execute<WalletReconciliationSnapshot[]>(`
          SELECT w.id AS "walletId",w.currency,trunc(w.balance,2)::text AS "storedBalance",
            trunc(l.balance,2)::text AS "calculatedBalance",trunc(w.balance-l.balance,2)::text AS difference,
            l.entries::text AS "checkedEntries"
          FROM wagering.wallets w
          CROSS JOIN LATERAL (
            SELECT COALESCE(sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END),0) AS balance,
              count(*) AS entries FROM wagering.wallet_ledger_entries WHERE wallet_id=w.id
          ) l WHERE w.id=?`, [walletId]);
        return rows[0] ?? null;
      });
    } catch (error) { throwStorageError(error, 'reconciliation', { walletId }); }
  }
}
