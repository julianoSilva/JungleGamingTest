import { MikroORM } from '@mikro-orm/postgresql';
import { ApplicationError } from '../../../shared/application/application-error';
import { WagerEntity, type WagerRecord } from '../../../shared/infrastructure/persistence/entities';
import { rehydrateWager } from '../../../shared/infrastructure/persistence/mappers';
import { throwStorageError } from '../../../shared/infrastructure/persistence/database-errors';
import type { WagerTransactionReader } from '../application/wager-transaction-reader';
import type { TransactionView } from '../application/processing-result';
import { savedProcessingResult } from './saved-processing-result';

export class PostgresWagerTransactionReader implements WagerTransactionReader {
  constructor(private readonly orm: MikroORM) {}
  byId(id: string) { return this.find({ id }); }
  byExternal(providerId: string, externalTransactionId: string) { return this.find({ providerId, externalTransactionId }); }
  private async find(identity: { id: string } | { providerId: string; externalTransactionId: string }): Promise<TransactionView> {
    try {
      const row = await this.orm.em.fork().findOne(WagerEntity, identity);
      if (!row) throw new ApplicationError('TRANSACTION_NOT_FOUND', 'Transaction not found');
      return this.serialize(row);
    } catch (error) {
      if (error instanceof ApplicationError) throw error;
      throwStorageError(error, 'wager_lookup');
    }
  }
  private serialize(row: WagerRecord): TransactionView {
    const transaction = rehydrateWager(row);
    return { ...savedProcessingResult(row), providerId: transaction.providerId, externalTransactionId: transaction.externalTransactionId,
      playerId: transaction.playerId, walletId: transaction.walletId, roundId: transaction.roundId, gameId: transaction.gameId,
      kind: transaction.kind, money: transaction.money.toJSON(),
      ...(transaction.referenceExternalTransactionId === undefined ? {} : { referenceExternalTransactionId: transaction.referenceExternalTransactionId }),
      referenceTransactionId: transaction.referenceTransactionId ?? null,
      createdAt: transaction.createdAt.toISOString(), processedAt: transaction.processedAt?.toISOString() ?? null };
  }
}
