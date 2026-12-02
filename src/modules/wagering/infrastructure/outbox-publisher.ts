import { MikroORM } from '@mikro-orm/postgresql';
import { SendMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { OutboxEntity } from '../../../shared/infrastructure/persistence/entities';
import { rehydrateOutbox } from '../../../shared/infrastructure/persistence/mappers';
import { logger, safeErrorCode, withLogContext } from '../../../shared/infrastructure/observability/logger';
import { metrics } from '../../../shared/infrastructure/observability/metrics';

export type PublishResult = 'idle' | 'published' | 'retry' | 'superseded';
export const CLAIM_OUTBOX_SQL = `UPDATE wagering.outbox_messages
  SET lease_token=?,leased_until=clock_timestamp()+(? * interval '1 millisecond')
  WHERE id=(SELECT id FROM wagering.outbox_messages
    WHERE published_at IS NULL AND (next_attempt_at IS NULL OR next_attempt_at<=clock_timestamp())
      AND (leased_until IS NULL OR leased_until<=clock_timestamp())
    ORDER BY occurred_at,id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING id`;
export class OutboxPublisher {
  constructor(private readonly orm: MikroORM, private readonly sqs: SQSClient,
    private readonly queueUrl: string, private readonly leaseMs = 60_000) {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 100 || leaseMs > 300_000) throw new Error('Invalid outbox lease duration');
  }
  async pollOnce(): Promise<PublishResult> {
    return withLogContext({ service: 'worker', source: 'outbox' }, () => this.poll());
  }
  private async poll(): Promise<PublishResult> {
    const token = crypto.randomUUID();
    const claimed = await this.orm.em.fork().transactional(async (em) => {
      await em.execute("SET LOCAL statement_timeout='10s'");
      const ids = await em.execute<{ id: string }[]>(CLAIM_OUTBOX_SQL, [token, this.leaseMs]);
      return ids[0] ? await em.findOneOrFail(OutboxEntity, { id: ids[0].id }) : null;
    });
    if (!claimed) return 'idle';
    const message = rehydrateOutbox(claimed);
    const data = message.payload.data as Record<string, unknown> | undefined;
    const identifiers = { correlationId: message.payload.correlationId, causationId: message.payload.causationId,
      eventId: message.id, walletId: message.aggregateId, transactionId: data?.transactionId, providerId: data?.providerId };
    try {
      const payload = message.payload;
      if (payload.eventId !== message.id || payload.eventType !== message.eventType || payload.aggregateId !== message.aggregateId ||
        typeof payload.version !== 'number' || !Number.isSafeInteger(payload.version) || payload.version < 1) {
        throw new Error('Invalid integration-event envelope');
      }
      // Claim is already committed; never hold a financial SQL transaction over broker I/O.
      try {
        await this.sqs.send(new SendMessageCommand({ QueueUrl: this.queueUrl, MessageBody: JSON.stringify(payload),
          MessageGroupId: message.aggregateId, MessageDeduplicationId: message.id }), { requestTimeout: 5000 });
        metrics.send('confirmed');
      } catch (error) { metrics.send('error'); throw error; }
      const updated = await this.orm.em.fork().execute<{ id: string; delay: string }[]>(`UPDATE wagering.outbox_messages
        SET published_at=clock_timestamp(),lease_token=NULL,leased_until=NULL
        WHERE id=? AND lease_token=? AND published_at IS NULL RETURNING id,extract(epoch FROM (published_at-occurred_at)) AS delay`, [message.id, token]);
      if (updated.length) { metrics.published(Number(updated[0]!.delay)); logger.log('info', 'outbox_published', identifiers); }
      return updated.length ? 'published' : 'superseded';
    } catch (error) {
      logger.log('warn', 'outbox_publish_failed', { ...identifiers, code: safeErrorCode(error) });
      // If recording the retry also fails, the lease remains reclaimable after expiry.
      const [clock] = await this.orm.em.fork().execute<{ now: string }[]>('SELECT clock_timestamp() AS now');
      message.scheduleRetry(new Date(clock!.now));
      const updated = await this.orm.em.fork().execute<{ id: string }[]>(`UPDATE wagering.outbox_messages
        SET attempts=?,next_attempt_at=?,lease_token=NULL,leased_until=NULL
        WHERE id=? AND lease_token=? AND published_at IS NULL RETURNING id`,
      [message.attempts, message.nextAttemptAt!, message.id, token]);
      if (!updated.length) return 'superseded';
      metrics.retry('outbox');
      logger.log('warn', 'retry_scheduled', { ...identifiers, stage: 'outbox', attempt: message.attempts, code: safeErrorCode(error) });
      return 'retry';
    }
  }
}
