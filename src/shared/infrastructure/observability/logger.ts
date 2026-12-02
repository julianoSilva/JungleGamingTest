import { AsyncLocalStorage } from 'node:async_hooks';
import type { LogLevel, OperationalLogger } from '../../application/operational-logger';

interface LogContext {
  service?: 'api' | 'worker'; source?: string; correlationId?: string | undefined; messageId?: string | undefined;
  transactionId?: string | undefined; walletId?: string | undefined; providerId?: string | undefined; causationId?: string | undefined;
}
const context = new AsyncLocalStorage<LogContext>();
export const logContext = () => context.getStore() ?? {};
export function withLogContext<T>(fields: LogContext, action: () => T): T {
  return context.run({ ...logContext(), ...fields }, action);
}
const events = new Set(['wager_committed', 'wager_replayed', 'processing_failed', 'sqs_acknowledged', 'sqs_ack_failed',
  'retry_scheduled', 'dlq_send_confirmed', 'reference_checked', 'outbox_published', 'outbox_publish_failed',
  'reconciliation_completed', 'reconciliation_discrepancy', 'dependency_check_failed', 'metrics_scrape_failed',
  'worker_shutdown', 'observability_failed', 'sqs_poll_failed', 'sqs_visibility_failed', 'background_worker_failed', 'service_started', 'framework_event']);
const codes = new Set(['INVALID_INPUT', 'INVALID_CURSOR', 'INVALID_MONEY', 'INVALID_TRANSACTION', 'CURRENCY_MISMATCH',
  'WALLET_NOT_FOUND', 'WALLET_EXISTS', 'TRANSACTION_NOT_FOUND', 'IDEMPOTENCY_CONFLICT', 'EXTERNAL_TRANSACTION_CONFLICT',
  'INBOX_CONFLICT', 'INSUFFICIENT_FUNDS', 'REVERSAL_INSUFFICIENT_FUNDS', 'BALANCE_LIMIT_EXCEEDED', 'REFERENCE_MISMATCH',
  'REFERENCE_NOT_PROCESSED', 'REFERENCE_EXPIRED', 'ALREADY_REVERSED', 'PERMANENT_INFRASTRUCTURE_FAILURE',
  'STORAGE_UNAVAILABLE', 'STORAGE_FAILURE', 'DATABASE_POOL_TIMEOUT', 'AUTHENTICATION_REQUIRED', 'AUTHENTICATION_UNAVAILABLE', 'ACCESS_DENIED', 'INVALID_TRANSACTION_STATE', 'RETRY_EXHAUSTED', 'UNKNOWN_ERROR',
  '23505', '23514', '23503', '23502', '40001', '40P01', '55P03', '42P01', '42703', 'P0001', '08006', '08003',
  '57P01', '57P02', '57P03', '53300', '57014', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN']);
export function safeErrorCode(error: unknown): string {
  try {
    if (error instanceof Error && error.name === 'KnexTimeoutError') return 'DATABASE_POOL_TIMEOUT';
    const candidate = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    return typeof candidate === 'string' && codes.has(candidate) ? candidate : 'UNKNOWN_ERROR';
  } catch { return 'UNKNOWN_ERROR'; }
}
const identifiers = ['correlationId', 'messageId', 'transactionId', 'walletId', 'providerId'] as const;
const strings = ['causationId', 'brokerMessageId', 'eventId', 'source', 'stage', 'status', 'kind', 'phase'] as const;
function safeString(value: unknown): string | null {
  return typeof value === 'string' ? value.replace(/[^\x21-\x7e]/g, '_').slice(0, 200) : null;
}

/** Allowlist serialization; a failed sink must never escape into financial control flow. */
export class JsonOperationalLogger implements OperationalLogger {
  constructor(private readonly sink: (line: string) => void = line => console.log(line),
    private readonly fallback: (line: string) => void = line => console.error(line)) {}
  log(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
    try {
      const scoped = logContext();
      const record: Record<string, unknown> = { timestamp: new Date().toISOString(), level,
        event: events.has(event) ? event : 'observability_failed', service: scoped.service ?? 'api' };
      for (const key of identifiers) record[key] = safeString(fields[key] ?? scoped[key]);
      for (const key of strings) {
        const value = fields[key] ?? (key === 'source' || key === 'causationId' ? scoped[key] : undefined);
        if (value !== undefined) record[key] = safeString(value);
      }
      if (fields.code !== undefined) record.code = safeErrorCode({ code: fields.code });
      for (const key of ['attempt', 'durationMs', 'checkedEntries']) {
        const value = fields[key]; if (typeof value === 'number' && Number.isFinite(value) && value >= 0) record[key] = value;
      }
      for (const key of ['idempotentReplay', 'consistent', 'transient']) if (typeof fields[key] === 'boolean') record[key] = fields[key];
      this.sink(JSON.stringify(record));
    } catch {
      try { this.fallback(JSON.stringify({ timestamp: new Date().toISOString(), level: 'error', event: 'observability_failed',
        service: logContext().service ?? 'api', correlationId: null, messageId: null, transactionId: null, walletId: null, providerId: null })); }
      catch { /* Logging cannot change an application outcome, even when both outputs fail. */ }
    }
  }
}
export const logger = new JsonOperationalLogger();
