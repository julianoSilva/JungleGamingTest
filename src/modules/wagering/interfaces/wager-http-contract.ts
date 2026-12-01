import type { ProcessingResult } from '../application/processing-result';

// Submission status is independent of first delivery vs replay. Lookup endpoints return 200.
export const SUBMISSION_HTTP_STATUS = Object.freeze({
  PENDING: 202, PENDING_REFERENCE: 202, PROCESSED: 200, REJECTED: 422, FAILED: 500,
} as const satisfies Record<ProcessingResult['status'], number>);

// Known errors before a durable outcome exists. INVALID_TRANSACTION_STATE is a programming error.
export { HTTP_ERROR_STATUS as WAGER_ERROR_HTTP_STATUS } from '../../../shared/interfaces/http-error-status';
