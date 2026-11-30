import type { Wallet } from '../../wallets/domain/wallet';
import type { WalletLedgerEntry } from '../../wallets/domain/wallet-ledger-entry';
import type { WagerTransaction } from '../domain/wager-transaction';
import type { OutboxMessage } from '../../../shared/domain/outbox-message';
import type { PreparedWagerRequest } from './wager-request';
import type { ProcessingResult, SubmissionResponse } from './processing-result';

export interface WagerProcessingState {
  readonly wallet: Wallet | null;
  readonly reference: WagerTransaction | null;
  readonly reversalAlreadyProcessed: boolean;
  readonly now: Date;
}
export interface WagerProcessingChanges {
  readonly wallet: Wallet;
  readonly transaction: WagerTransaction;
  readonly ledger?: WalletLedgerEntry;
  readonly events: readonly OutboxMessage[];
  readonly result: ProcessingResult;
  readonly referenceRetry?: { readonly attempts: number; readonly nextAttemptAt: Date; readonly expiresAt: Date };
}

/**
 * The future adapter must load state under the wallet lock, invoke decide inside
 * its SQL transaction, and persist every returned change atomically. It must
 * resolve existing identities before invoking decide and return saved replays.
 * This port has no production implementation until the persistence milestone.
 */
export interface WagerProcessingStore {
  run(request: PreparedWagerRequest,
    decide: (state: WagerProcessingState) => WagerProcessingChanges): Promise<SubmissionResponse>;
}
