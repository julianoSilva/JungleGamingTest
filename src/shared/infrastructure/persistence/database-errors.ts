import { ApplicationError } from '../../application/application-error';
import { logger, safeErrorCode } from '../observability/logger';

export function databaseErrorCode(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : '';
}
export function isRetryableTransactionError(error: unknown): boolean {
  return ['40001', '40P01', '55P03'].includes(databaseErrorCode(error));
}
export function isTransientDatabaseError(error: unknown): boolean {
  const code = databaseErrorCode(error);
  return (error instanceof Error && error.name === 'KnexTimeoutError') || code.startsWith('08') ||
    ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN',
      '57P01', '57P02', '57P03', '53300', '57014'].includes(code) || isRetryableTransactionError(error);
}
export function throwStorageError(error: unknown, operation: string, identifiers: Record<string, string> = {}): never {
  const transient = isTransientDatabaseError(error);
  // ORM exception messages can contain financial SQL parameters. Log only safe fields.
  logger.log('error', 'processing_failed', { stage: operation, code: safeErrorCode(error), transient, ...identifiers });
  throw new ApplicationError(transient ? 'STORAGE_UNAVAILABLE' : 'STORAGE_FAILURE',
    transient ? 'Storage is temporarily unavailable' : 'Storage operation failed');
}
