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
/** Trusted HTTP admission callback; no token or identity-provider types enter financial processing. */
export type AuthorizeExistingWager = (resource: { providerId: string; walletId: string }) => Promise<void>;
export interface WagerStoreContext { correlationId: string; causationId?: string; authorizeExisting?: AuthorizeExistingWager }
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
 * precise conflicts before decide runs. HTTP supplies a trusted stored-resource
 * authorization callback; accepted internal worker deliveries need no bearer token.
 */
export interface WagerProcessingStore {
  run(request: PreparedWagerRequest,
    decide: (state: WagerProcessingState) => WagerProcessingChanges, delivery?: InboxDelivery,
    context?: WagerStoreContext): Promise<SubmissionResponse>;
}
