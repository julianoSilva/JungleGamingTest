import { Pool } from 'pg';
import { Gauge, Registry } from '@prometheus-io/client';
import { metrics, type OperationalMetrics } from './metrics';
import { logger, safeErrorCode } from './logger';

export class MetricsExporter {
  private readonly pool: Pool;
  constructor(databaseUrl: string, private readonly observations: OperationalMetrics = metrics) {
    this.pool = new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 2000,
      statement_timeout: 2000, query_timeout: 2500, idleTimeoutMillis: 10_000 });
    this.pool.on('error', error => logger.log('warn', 'dependency_check_failed',
      { stage: 'metrics_pool', code: safeErrorCode(error) }));
  }
  get contentType() { return this.observations.registry.contentType; }
  async scrape(): Promise<string> {
    try {
      // One statement snapshot and clock. Scrape-local gauges prevent concurrent scrapes racing.
      const { rows } = await this.pool.query(`WITH clock AS MATERIALIZED (SELECT statement_timestamp() AS now),
        outbox AS (SELECT count(*) AS pending, GREATEST(0,COALESCE(extract(epoch FROM ((SELECT now FROM clock)-min(occurred_at))),0)) AS age
          FROM wagering.outbox_messages WHERE published_at IS NULL),
        refs AS (SELECT count(*) AS pending, count(*) FILTER (WHERE next_attempt_at IS NULL OR next_attempt_at<=(SELECT now FROM clock)) AS due
          FROM wagering.wager_transactions WHERE status='PENDING_REFERENCE')
        SELECT (SELECT COALESCE(json_agg(t),'[]'::json) FROM (SELECT kind,status,count(*) AS count FROM wagering.wager_transactions GROUP BY kind,status) t) AS transactions,
          outbox.pending AS outbox_pending,outbox.age AS outbox_age,refs.pending AS reference_pending,refs.due AS reference_due FROM outbox,refs`);
      const snapshot = rows[0];
      const registry = new Registry();
      const current = new Gauge({ name: 'wagering_transactions_current', help: 'Current durable transaction counts.', labelNames: ['kind', 'status'], registers: [registry] });
      for (const kind of ['OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK']) {
        for (const status of ['PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED']) current.set({ kind, status }, 0);
      }
      for (const row of snapshot.transactions) current.set({ kind: row.kind, status: row.status }, Number(row.count));
      for (const [name, value, help] of [
        ['outbox_pending', snapshot.outbox_pending, 'Unpublished events including leased and delayed rows.'],
        ['outbox_oldest_age_seconds', snapshot.outbox_age, 'Age of oldest unpublished event, zero when empty.'],
        ['reference_pending', snapshot.reference_pending, 'All durable pending-reference rows.'],
        ['reference_due', snapshot.reference_due, 'Pending-reference rows due in this snapshot.'],
      ]) new Gauge({ name: `wagering_${name}`, help, registers: [registry] }).set(Number(value));
      return (await this.observations.registry.metrics()) + '\n' + await registry.metrics();
    } catch (error) {
      logger.log('warn', 'metrics_scrape_failed', { code: safeErrorCode(error) });
      throw new Error('Metrics are temporarily unavailable');
    }
  }
  async close() { await this.pool.end(); }
  onModuleDestroy() { return this.close(); }
}
