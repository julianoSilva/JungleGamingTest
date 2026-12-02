export type ApplicationErrorCode = 'INVALID_INPUT' | 'INVALID_CURSOR' | 'WALLET_NOT_FOUND' | 'WALLET_EXISTS'
  | 'STORAGE_UNAVAILABLE' | 'STORAGE_FAILURE' | 'EXTERNAL_TRANSACTION_CONFLICT' | 'TRANSACTION_NOT_FOUND' | 'INBOX_CONFLICT'
  | 'AUTHENTICATION_REQUIRED' | 'AUTHENTICATION_UNAVAILABLE' | 'ACCESS_DENIED';

export class ApplicationError extends Error {
  constructor(public readonly code: ApplicationErrorCode, message: string) { super(message); }
}
