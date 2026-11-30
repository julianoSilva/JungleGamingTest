export type ApplicationErrorCode = 'INVALID_INPUT' | 'INVALID_CURSOR' | 'WALLET_NOT_FOUND' | 'WALLET_EXISTS'
  | 'STORAGE_UNAVAILABLE' | 'STORAGE_FAILURE';

export class ApplicationError extends Error {
  constructor(public readonly code: ApplicationErrorCode, message: string) { super(message); }
}
