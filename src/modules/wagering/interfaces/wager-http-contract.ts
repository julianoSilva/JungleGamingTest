import type { ApplicationErrorCode } from '../../../shared/application/application-error';
import type { FailureCode } from '../../../shared/domain/domain-error';
import type { ProcessingResult } from '../application/processing-result';

// Submission status is independent of first delivery vs replay. Lookup endpoints return 200.
export const SUBMISSION_HTTP_STATUS = Object.freeze({
  PENDING: 202, PENDING_REFERENCE: 202, PROCESSED: 200, REJECTED: 422, FAILED: 500,
} as const satisfies Record<ProcessingResult['status'], number>);

// Known errors before a durable outcome exists. INVALID_TRANSACTION_STATE is a programming error.
export const WAGER_ERROR_HTTP_STATUS = Object.freeze({
  INVALID_INPUT: 400, INVALID_CURSOR: 400, INVALID_MONEY: 400, INVALID_TRANSACTION: 400, CURRENCY_MISMATCH: 400,
  WALLET_NOT_FOUND: 404, TRANSACTION_NOT_FOUND: 404, WALLET_EXISTS: 409,
  IDEMPOTENCY_CONFLICT: 409, EXTERNAL_TRANSACTION_CONFLICT: 409,
  INBOX_CONFLICT: 409,
  INSUFFICIENT_FUNDS: 422, REVERSAL_INSUFFICIENT_FUNDS: 422, BALANCE_LIMIT_EXCEEDED: 422,
  REFERENCE_MISMATCH: 422, REFERENCE_NOT_PROCESSED: 422, REFERENCE_EXPIRED: 422, ALREADY_REVERSED: 422,
  STORAGE_UNAVAILABLE: 503, STORAGE_FAILURE: 500, INVALID_TRANSACTION_STATE: 500, PERMANENT_INFRASTRUCTURE_FAILURE: 500,
} as const satisfies Record<ApplicationErrorCode | FailureCode, number>);
