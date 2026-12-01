import type { TransactionView } from './processing-result';

export const WAGER_TRANSACTION_READER = Symbol('WAGER_TRANSACTION_READER');
export interface WagerTransactionReader {
  byId(id: string): Promise<TransactionView>;
  byExternal(providerId: string, externalTransactionId: string): Promise<TransactionView>;
}
