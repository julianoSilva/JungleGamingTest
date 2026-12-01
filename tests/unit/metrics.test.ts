import { expect, spyOn, test } from 'bun:test';
import { Counter } from '@prometheus-io/client';
import { OperationalMetrics } from '../../src/shared/infrastructure/observability/metrics';
import { observation } from '../metrics-helpers';
import { ProcessWager } from '../../src/modules/wagering/application/process-wager';

test('metric names, histogram units/buckets and finite label sets have a valid Prometheus exposition', async () => {
  const metrics = new OperationalMetrics();
  metrics.committed('http', 'BET', 'PROCESSED'); metrics.replay('sqs', 'inbox'); metrics.retry('outbox');
  metrics.lockConflict('wager', '40001'); metrics.processing('http', 'processed', 0.1); metrics.published(10); metrics.reconcile('discrepancy');
  const text = await metrics.registry.metrics();
  expect(text).toContain('# TYPE wagering_transaction_outcomes_total counter');
  expect(text).toContain('wagering_processing_duration_seconds_bucket{le="0.1",source="http",outcome="processed"} 1');
  expect(text).toContain('wagering_outbox_publish_delay_seconds_bucket{le="86400"} 1');
  expect(await observation('reconciliation_discrepancies_total', {}, '', metrics)).toBe(1);
  expect(await observation('lock_conflicts_total', { reason: 'serialization_failure' }, '', metrics)).toBe(1);
});
test('arbitrary identifiers and invalid observations cannot create unbounded label values', async () => {
  const metrics = new OperationalMetrics(); const privateId = crypto.randomUUID();
  metrics.committed(privateId, 'BET', 'PROCESSED'); metrics.committed('http', privateId, 'PROCESSED'); metrics.committed('http', 'BET', privateId);
  metrics.processing(privateId, 'processed', 1); metrics.processing('http', 'processed', NaN); metrics.processing('http', 'processed', -1);
  metrics.deadLetter(privateId); metrics.lockConflict('wager', privateId);
  const text = await metrics.registry.metrics(); expect(text).not.toContain(privateId); expect(text).toContain('reason="UNKNOWN_ERROR"');
});
test('metrics failures cannot escape into financial callers', () => {
  const metrics = new OperationalMetrics();
  const counter = metrics.registry.getSingleMetric('wagering_transaction_outcomes_total') as Counter<string>;
  const failure = spyOn(counter, 'inc').mockImplementation(() => { throw new Error('registry failed'); });
  try { expect(() => metrics.committed('http', 'BET', 'PROCESSED')).not.toThrow(); } finally { failure.mockRestore(); }
});
test('fresh registries reset process observations, while histograms clamp durable clock skew', async () => {
  const first = new OperationalMetrics(); first.committed('http', 'BET', 'PROCESSED'); first.published(-1);
  expect(await observation('transaction_outcomes_total', {}, '', first)).toBe(1);
  expect(await observation('outbox_publish_delay_seconds', {}, '_sum', first)).toBe(0);
  const restarted = new OperationalMetrics(); expect(await observation('transaction_outcomes_total', {}, '', restarted)).toBe(0);
});
test('even a throwing observer preserves synchronous validation errors rather than replacing them', () => {
  const observer = { processing() { throw new Error('observer failed'); } };
  const processor = new ProcessWager({ run: async () => { throw new Error('Store should not run'); } }, undefined, observer);
  expect(() => processor.execute({}, 'key', { correlationId: 'test' })).toThrow();
});
