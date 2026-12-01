import { ApplicationError } from '../../../shared/application/application-error';
import { Money } from '../../../shared/domain/money';
import type { WagerRecord } from '../../../shared/infrastructure/persistence/entities';
import { WAGER_REJECTION_CODES, type ProcessingResult } from '../application/processing-result';

export function savedProcessingResult(row: WagerRecord): ProcessingResult {
  const result = row.result;
  const balance = result?.balance;
  const validBalance = balance !== null && typeof balance === 'object' &&
    'amount' in balance && typeof balance.amount === 'string' && /^(0|[1-9]\d*)\.\d{2}$/.test(balance.amount) &&
    'currency' in balance && balance.currency === row.currency;
  if (!result || result.transactionId !== row.id || result.status !== row.status || !validBalance ||
    (row.status === 'REJECTED' || row.status === 'FAILED' ? result.failureCode !== row.failureCode || !row.failureCode : result.failureCode !== undefined) ||
    (row.status === 'FAILED' && row.failureCode !== 'PERMANENT_INFRASTRUCTURE_FAILURE') ||
    (row.status === 'REJECTED' && !WAGER_REJECTION_CODES.some((code) => code === row.failureCode))) {
    throw new ApplicationError('STORAGE_FAILURE', 'Saved transaction outcome is missing or inconsistent');
  }
  try { Money.from(balance as { amount: string; currency: string }); }
  catch { throw new ApplicationError('STORAGE_FAILURE', 'Saved transaction balance is invalid'); }
  return { transactionId: row.id, status: row.status, balance,
    ...(row.failureCode ? { failureCode: row.failureCode } : {}) } as ProcessingResult;
}
