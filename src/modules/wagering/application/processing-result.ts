import type { MoneyProps } from '../../../shared/domain/money';
import type { WagerPayload } from './wager-request';
import type { WagerKind } from '../domain/wager-transaction';

export const WAGER_REJECTION_CODES = ['INSUFFICIENT_FUNDS', 'REVERSAL_INSUFFICIENT_FUNDS',
  'BALANCE_LIMIT_EXCEEDED', 'REFERENCE_MISMATCH', 'REFERENCE_NOT_PROCESSED', 'REFERENCE_EXPIRED', 'ALREADY_REVERSED'] as const;
export type WagerRejectionCode = typeof WAGER_REJECTION_CODES[number];
interface ResultBase { readonly transactionId: string; readonly balance: Readonly<MoneyProps> }

// Persist this outcome, without transport/replay metadata, in wager_transactions.result.
export type ProcessingResult = ResultBase & (
  | { readonly status: 'PROCESSED' }
  | { readonly status: 'PENDING' | 'PENDING_REFERENCE' }
  | { readonly status: 'REJECTED'; readonly failureCode: WagerRejectionCode }
  | { readonly status: 'FAILED'; readonly failureCode: 'PERMANENT_INFRASTRUCTURE_FAILURE' }
);
export type SubmissionResponse = ProcessingResult & { readonly idempotentReplay: boolean };
export type TransactionView = ProcessingResult & Omit<WagerPayload, 'kind'> & {
  readonly kind: WagerKind;
  readonly referenceTransactionId: string | null;
  readonly createdAt: string;
  readonly processedAt: string | null;
};

/** The caller supplies the persisted outcome, never the wallet's current balance. */
export function submissionResponse(saved: ProcessingResult, idempotentReplay: boolean): SubmissionResponse {
  return { ...structuredClone(saved), idempotentReplay };
}
