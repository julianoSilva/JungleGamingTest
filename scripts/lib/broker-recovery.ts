import { Client } from 'pg';
import { GetQueueAttributesCommand, GetQueueUrlCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { Environment } from '../../src/config/environment';

export class BrokerRecoveryError extends Error {
  constructor(readonly code: string, readonly confirmed = 0, readonly uncertainEventId?: string) {
    super(code); this.name = 'BrokerRecoveryError';
  }
}
export function recoveryArguments(args: string[]) {
  if (new Set(args).size !== args.length || args.some(arg => !['--apply','--resume','--help'].includes(arg)) ||
      (args.includes('--resume') && !args.includes('--apply')) || (args.includes('--help') && args.length !== 1)) {
    throw new BrokerRecoveryError('INVALID_ARGUMENTS');
  }
  return { apply: args.includes('--apply'), resume: args.includes('--resume'), help: args.includes('--help') };
}
export function validateRecoveryTargets(databaseUrl: string, endpoint: string | undefined) {
  try {
    const db = new URL(databaseUrl); const broker = new URL(endpoint ?? '');
    if (!['postgres:','postgresql:'].includes(db.protocol) || db.search || db.hash ||
        !['localhost','127.0.0.1','[::1]','postgres'].includes(db.hostname) || !/^\/(wagering|wager_test_[a-f0-9]{32})$/.test(db.pathname) ||
        !['http:','https:'].includes(broker.protocol) || broker.username || broker.password || broker.search || broker.hash || broker.pathname !== '/' ||
        !['localhost','127.0.0.1','[::1]','localstack'].includes(broker.hostname)) throw new Error();
  } catch { throw new BrokerRecoveryError('LOCAL_RECOVERY_TARGETS_REQUIRED'); }
}
interface PublishedEvent { id: string; aggregate_id: string; event_type: string; payload: Record<string, unknown> }
export function validateRecoveryEnvelope(row: PublishedEvent) {
  const p = row.payload;
  if (!p || typeof p !== 'object' || Array.isArray(p) || p.eventId !== row.id || p.aggregateId !== row.aggregate_id ||
      p.eventType !== row.event_type || !['WagerTransactionProcessed','WagerTransactionRejected','WagerTransactionPendingReference','WalletBalanceChanged'].includes(row.event_type) ||
      p.version !== 1 || typeof p.correlationId !== 'string' || !p.correlationId ||
      typeof p.occurredAt !== 'string' || !Number.isFinite(Date.parse(p.occurredAt)) ||
      !p.data || typeof p.data !== 'object' || Array.isArray(p.data)) throw new BrokerRecoveryError('INVALID_STORED_ENVELOPE');
}

/** Operator-only local recovery. Source is read-only; no financial/outbox state is rewritten. */
export async function recoverPublishedEvents(environment: Environment, options: { apply: boolean; resume: boolean }) {
  validateRecoveryTargets(environment.databaseUrl, environment.sqsEndpoint);
  if (options.resume && !options.apply) throw new BrokerRecoveryError('INVALID_ARGUMENTS');
  const names = [environment.inputQueueName, environment.dlqName, environment.eventsQueueName];
  if (new Set(names).size !== 3 || names.some(name => !/^[A-Za-z0-9_-]{1,75}\.fifo$/.test(name))) throw new BrokerRecoveryError('DISTINCT_FIFO_QUEUES_REQUIRED');
  const db = new Client({ connectionString: environment.databaseUrl, connectionTimeoutMillis: 3000, query_timeout: 10000, statement_timeout: 10000 });
  const sqs = new SQSClient({ endpoint: environment.sqsEndpoint!, region: environment.awsRegion,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, maxAttempts: 1,
    requestHandler: { connectionTimeout: 2000, requestTimeout: 5000, throwOnRequestTimeout: true } });
  let confirmed = 0; let sending: string | undefined;
  try {
    await db.connect();
    // A read-only MVCC snapshot keeps validation and send selection identical. It holds no wallet locks.
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const counts = (await db.query(`SELECT count(*) FILTER (WHERE published_at IS NOT NULL)::int AS published,
      count(*) FILTER (WHERE published_at IS NULL)::int AS pending,
      count(*) FILTER (WHERE published_at IS NULL AND leased_until>clock_timestamp())::int AS active_leases
      FROM wagering.outbox_messages`)).rows[0];
    const queues = [];
    for (const QueueName of names) {
      const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName }));
      if (!QueueUrl) throw new BrokerRecoveryError('QUEUES_MUST_BE_PROVISIONED');
      const result = await sqs.send(new GetQueueAttributesCommand({ QueueUrl,
        AttributeNames: ['FifoQueue','ApproximateNumberOfMessages','ApproximateNumberOfMessagesNotVisible','ApproximateNumberOfMessagesDelayed'] }));
      const attributes = result.Attributes ?? {};
      const depth = ['ApproximateNumberOfMessages','ApproximateNumberOfMessagesNotVisible','ApproximateNumberOfMessagesDelayed']
        .map(key => Number(attributes[key as keyof typeof attributes]));
      if (attributes.FifoQueue !== 'true' || depth.some(value => !Number.isSafeInteger(value) || value < 0)) throw new BrokerRecoveryError('UNVERIFIED_QUEUE_STATE');
      queues.push({ name: QueueName, url: QueueUrl, depth: depth.reduce((a,b) => a+b,0) });
    }
    if (options.apply && (counts.active_leases > 0 || queues[0]!.depth > 0 || queues[1]!.depth > 0)) throw new BrokerRecoveryError('QUIESCE_PRODUCERS_AND_WORKERS');
    if (options.apply && !options.resume && queues[2]!.depth > 0) throw new BrokerRecoveryError('EVENT_QUEUE_NOT_EMPTY_USE_EXPLICIT_RESUME');
    async function* batches() {
      // One ordered scan per pass, rather than repeatedly sorting the retained history for each page.
      await db.query(`DECLARE recovery_events NO SCROLL CURSOR FOR SELECT id,aggregate_id,event_type,payload
        FROM wagering.outbox_messages WHERE published_at IS NOT NULL ORDER BY occurred_at,id`);
      try {
        while (true) {
          const rows = (await db.query<PublishedEvent>('FETCH FORWARD 100 FROM recovery_events')).rows;
          if (!rows.length) return;
          yield rows;
        }
      } finally { await db.query('CLOSE recovery_events').catch(() => {}); }
    }
    // Validate the entire retained selection before the first send, including later batches.
    let validated = 0;
    for await (const rows of batches()) for (const row of rows) { validateRecoveryEnvelope(row); validated++; }
    if (validated !== counts.published) throw new BrokerRecoveryError('SOURCE_COUNT_MISMATCH');
    if (options.apply) for await (const rows of batches()) for (const row of rows) {
      sending = row.id;
      const result = await sqs.send(new SendMessageCommand({ QueueUrl: queues[2]!.url, MessageBody: JSON.stringify(row.payload),
        MessageGroupId: row.aggregate_id, MessageDeduplicationId: row.id }));
      if (!result.MessageId) throw new Error('Missing broker confirmation');
      confirmed++; sending = undefined;
    }
    await db.query('COMMIT');
    return { mode: options.apply ? 'apply' : 'preview', publishedEventsSelected: validated, pendingForNormalPublisher: counts.pending,
      confirmedSendResponses: confirmed, queues: queues.map(({name,depth}) => ({name,depth})),
      sourceReadOnly: true, stableEventIds: true, duplicateDeliveryPossible: true };
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    if (error instanceof BrokerRecoveryError) throw error;
    throw new BrokerRecoveryError('RECOVERY_INTERRUPTED', confirmed, sending);
  } finally { sqs.destroy(); await db.end().catch(() => {}); }
}
