import { MikroORM } from '@mikro-orm/postgresql';
import { ApplicationError } from '../../../shared/application/application-error';
import { WalletEntity, WagerEntity, LedgerEntity, OutboxEntity, type LedgerRecord } from '../../../shared/infrastructure/persistence/entities';
import { walletRecord, newWagerRecord, ledgerRecord, newOutboxRecord, rehydrateWallet, rehydrateLedger } from '../../../shared/infrastructure/persistence/mappers';
import type { OpeningRecords, WalletStore } from '../application/wallet-store';

export class PostgresWalletStore implements WalletStore {
  constructor(private readonly orm: MikroORM) {}

  async create(records: OpeningRecords): Promise<void> {
    try {
      await this.orm.em.fork().transactional(async (em) => {
        em.persist(em.create(WalletEntity, walletRecord(records.wallet)));
        await em.flush();
        if (records.transaction && records.ledger) {
          const transaction = newWagerRecord(records.transaction);
          transaction.result = { transactionId: transaction.id, status: 'PROCESSED', balance: records.wallet.balance.toJSON() };
          em.persist(em.create(WagerEntity, transaction));
          await em.flush();
          em.persist(em.create(LedgerEntity, ledgerRecord(records.ledger)));
          for (const event of records.events) em.persist(em.create(OutboxEntity, newOutboxRecord(event)));
          await em.flush();
        }
      });
    } catch (error) {
      const constraint = (error as { constraint?: string }).constraint;
      if (constraint === 'wallets_player_id_currency_key') {
        throw new ApplicationError('WALLET_EXISTS', 'A wallet already exists for this player and currency');
      }
      this.storageError(error);
    }
  }
  async find(id: string) {
    try {
      const row = await this.orm.em.fork().findOne(WalletEntity, { id });
      return row ? rehydrateWallet(row) : null;
    } catch (error) { this.storageError(error); }
  }
  async ledger(walletId: string, afterId: string | undefined, limit: number) {
    const em = this.orm.em.fork();
    try {
      if (afterId && !await em.findOne(LedgerEntity, { id: afterId, walletId })) {
        throw new ApplicationError('INVALID_CURSOR', 'Ledger cursor does not identify an entry in this wallet');
      }
      // Resolve the exact timestamp in PostgreSQL; JavaScript Date would discard microseconds.
      const after = afterId ? `AND (created_at,id) >
        (SELECT created_at,id FROM wagering.wallet_ledger_entries WHERE id=? AND wallet_id=?)` : '';
      const parameters = afterId ? [walletId, afterId, walletId, limit] : [walletId, limit];
      const rows = await em.getConnection().execute<LedgerRecord[]>(`
        SELECT id,wallet_id AS "walletId",transaction_id AS "transactionId",direction,amount,currency,
          balance_before AS "balanceBefore",balance_after AS "balanceAfter",created_at AS "createdAt"
        FROM wagering.wallet_ledger_entries WHERE wallet_id=? ${after}
        ORDER BY created_at,id LIMIT ?`, parameters);
      return rows.map(rehydrateLedger);
    } catch (error) {
      if (error instanceof ApplicationError) throw error;
      this.storageError(error);
    }
  }
  private storageError(error: unknown): never {
    const code = (error as { code?: string }).code ?? '';
    const transient = (error instanceof Error && error.name === 'KnexTimeoutError') || code.startsWith('08') || ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE',
      'ENOTFOUND', 'EAI_AGAIN', '57P01', '57P02', '57P03', '53300', '40001', '40P01', '55P03'].includes(code);
    // Do not serialize ORM errors: they can contain financial SQL parameters.
    console.error(JSON.stringify({ event: 'wallet_storage_error', code, transient }));
    throw new ApplicationError(transient ? 'STORAGE_UNAVAILABLE' : 'STORAGE_FAILURE',
      transient ? 'Wallet storage is temporarily unavailable' : 'Wallet storage operation failed');
  }
}
