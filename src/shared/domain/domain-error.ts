export type FailureCode =
  | 'INVALID_MONEY' | 'CURRENCY_MISMATCH' | 'INSUFFICIENT_FUNDS'
  | 'REVERSAL_INSUFFICIENT_FUNDS' | 'INVALID_TRANSACTION' | 'INVALID_TRANSACTION_STATE'
  | 'REFERENCE_MISMATCH' | 'REFERENCE_NOT_PROCESSED' | 'REFERENCE_EXPIRED'
  | 'ALREADY_REVERSED' | 'BALANCE_LIMIT_EXCEEDED' | 'IDEMPOTENCY_CONFLICT' | 'PERMANENT_INFRASTRUCTURE_FAILURE';

export class DomainError extends Error {
  constructor(public readonly code: FailureCode, message: string) {
    super(message);
    this.name = 'DomainError';
  }
}
