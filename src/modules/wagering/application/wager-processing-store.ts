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
export interface InboxDelivery {
  readonly consumerName: string;
  readonly messageId: string;
  readonly payloadHash: string;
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
 * inside one SQL transaction. Existing identities resolve to saved replays or
 * precise conflicts before decide runs. The PostgreSQL adapter remains internal
 * until the wagering transport modules are added.
 */
export interface WagerProcessingStore {
  run(request: PreparedWagerRequest,
    decide: (state: WagerProcessingState) => WagerProcessingChanges, delivery?: InboxDelivery,
    context?: { correlationId: string; causationId?: string }): Promise<SubmissionResponse>;
}
