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
 * The adapter loads state under the wallet lock and persists returned changes
 * inside one SQL transaction. Before external exposure it must also resolve
 * existing identities and return saved replays (Step 4). The current PostgreSQL
 * adapter fails closed on identity collisions and is not registered in Nest.
 */
export interface WagerProcessingStore {
  run(request: PreparedWagerRequest,
    decide: (state: WagerProcessingState) => WagerProcessingChanges): Promise<SubmissionResponse>;
}
