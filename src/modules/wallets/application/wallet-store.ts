import type { Wallet } from '../domain/wallet';
import type { WalletLedgerEntry } from '../domain/wallet-ledger-entry';
import type { WagerTransaction } from '../../wagering/domain/wager-transaction';
import type { OutboxMessage } from '../../../shared/domain/outbox-message';

export interface OpeningRecords {
  wallet: Wallet;
  transaction?: WagerTransaction;
  ledger?: WalletLedgerEntry;
  events: OutboxMessage[];
}
export interface WalletStore {
  create(records: OpeningRecords): Promise<void>;
  find(id: string): Promise<Wallet | null>;
  ledger(walletId: string, afterId: string | undefined, limit: number): Promise<WalletLedgerEntry[]>;
}
