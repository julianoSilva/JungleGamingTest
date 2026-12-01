import { Counter, Histogram, Registry } from '@prometheus-io/client';
import { logger } from './logger';

const sources = ['http', 'sqs', 'reference', 'opening'];
const kinds = ['OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK'];
const statuses = ['PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED'];
export const durationBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
export const publishBuckets = [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 300, 900, 3600, 86400];

/** One registry per process. Instrumentation must not escape into financial control flow. */
export class OperationalMetrics {
  readonly registry = new Registry();
  private counter(name: string, help: string, labels: string[] = []) {
    return new Counter({ name: `wagering_${name}`, help, labelNames: labels, registers: [this.registry] });
  }
  private readonly outcomes = this.counter('transaction_outcomes_total', 'Committed transaction status transitions.', ['source', 'kind', 'status']);
  private readonly duplicates = this.counter('duplicates_total', 'Identical saved-result replays.', ['source', 'layer']);
  private readonly retries = this.counter('retries_total', 'Started SQL retries or committed/confirmed retry schedules.', ['stage']);
  private readonly locks = this.counter('lock_conflicts_total', 'Observed PostgreSQL concurrency conflicts.', ['operation', 'reason']);
  private readonly dlq = this.counter('dlq_sends_total', 'Confirmed application DLQ sends, not automatic redrive.', ['reason']);
  private readonly duration = new Histogram({ name: 'wagering_processing_duration_seconds', help: 'Shared wager invocation duration including SQL retries.',
    labelNames: ['source', 'outcome'], buckets: durationBuckets, registers: [this.registry] });
  private readonly publishDelay = new Histogram({ name: 'wagering_outbox_publish_delay_seconds', help: 'Durable event to recorded publication delay.',
    buckets: publishBuckets, registers: [this.registry] });
  private readonly sends = this.counter('outbox_send_attempts_total', 'Completed broker send attempts, independently of SQL completion.', ['outcome']);
  private readonly reconciliations = this.counter('reconciliations_total', 'Valid reconciliation reads by result.', ['result']);
  private readonly discrepancies = this.counter('reconciliation_discrepancies_total', 'Completed inconsistent reconciliation observations.');

  private safe(action: () => void) {
    try { action(); } catch { logger.log('warn', 'observability_failed', { stage: 'metrics' }); }
  }
  committed(source: string, kind: string, status: string) {
    this.safe(() => { if (sources.includes(source) && kinds.includes(kind) && statuses.includes(status)) this.outcomes.inc({ source, kind, status }); });
  }
  replay(source: string, layer: 'inbox' | 'transaction') {
    this.safe(() => { if (sources.includes(source) && ['inbox', 'transaction'].includes(layer)) this.duplicates.inc({ source, layer }); });
  }
  retry(stage: 'sql' | 'sqs' | 'reference' | 'outbox') {
    this.safe(() => { if (['sql', 'sqs', 'reference', 'outbox'].includes(stage)) this.retries.inc({ stage }); });
  }
  lockConflict(operation: 'wager' | 'reference', code: string) {
    const reason = new Map([['55P03', 'lock_timeout'], ['40P01', 'deadlock'], ['40001', 'serialization_failure']]).get(code);
    if (reason && ['wager', 'reference'].includes(operation)) this.safe(() => this.locks.inc({ operation, reason }));
  }
  deadLetter(reason: string) {
    const allowed = ['INVALID_INPUT', 'INVALID_MONEY', 'INVALID_TRANSACTION', 'CURRENCY_MISMATCH', 'WALLET_NOT_FOUND',
      'IDEMPOTENCY_CONFLICT', 'EXTERNAL_TRANSACTION_CONFLICT', 'INBOX_CONFLICT', 'RETRY_EXHAUSTED'];
    this.safe(() => this.dlq.inc({ reason: allowed.includes(reason) ? reason : 'UNKNOWN_ERROR' }));
  }
  processing(source: string, outcome: string, seconds: number) {
    this.safe(() => {
      if (['http', 'sqs', 'reference'].includes(source) && ['processed', 'rejected', 'pending', 'pending_reference', 'replayed', 'failed', 'error'].includes(outcome)
        && Number.isFinite(seconds) && seconds >= 0) this.duration.observe({ source, outcome }, seconds);
    });
  }
  send(outcome: 'confirmed' | 'error') { this.safe(() => { if (['confirmed', 'error'].includes(outcome)) this.sends.inc({ outcome }); }); }
  published(seconds: number) { this.safe(() => { if (Number.isFinite(seconds)) this.publishDelay.observe(Math.max(0, seconds)); }); }
  reconcile(result: 'consistent' | 'discrepancy' | 'error') {
    this.safe(() => { if (['consistent', 'discrepancy', 'error'].includes(result)) {
      this.reconciliations.inc({ result }); if (result === 'discrepancy') this.discrepancies.inc();
    } });
  }
}
export const metrics = new OperationalMetrics();
