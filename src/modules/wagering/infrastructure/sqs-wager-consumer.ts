import { ReceiveMessageCommand, SendMessageCommand,
  type Message, type SQSClient } from '@aws-sdk/client-sqs';
import { ApplicationError } from '../../../shared/application/application-error';
import { DomainError } from '../../../shared/domain/domain-error';
import type { ProcessWager } from '../application/process-wager';
import { parseSqsWagerMessage } from '../interfaces/sqs-wager-message';
import { SqsReceipt } from './sqs-receipt';
import { logger, safeErrorCode, withLogContext } from '../../../shared/infrastructure/observability/logger';
import { metrics } from '../../../shared/infrastructure/observability/metrics';

export interface ConsumerOptions {
  inputQueueUrl: string; dlqUrl: string;
  visibilitySeconds?: number; waitSeconds?: number; maxReceiveCount?: number; retryMaximumSeconds?: number;
}
export type PollResult = 'empty' | 'acknowledged' | 'retry' | 'dlq';
const PERMANENT_CODES = new Set(['INVALID_INPUT', 'INVALID_MONEY', 'INVALID_TRANSACTION', 'CURRENCY_MISMATCH',
  'WALLET_NOT_FOUND', 'IDEMPOTENCY_CONFLICT', 'EXTERNAL_TRANSACTION_CONFLICT', 'INBOX_CONFLICT']);

export class SqsWagerConsumer {
  private readonly visibility: number;
  private readonly wait: number;
  private readonly attempts: number;
  private readonly retryMaximum: number;
  private receipt: SqsReceipt | undefined;
  private polling = false;
  constructor(private readonly sqs: SQSClient, private readonly processor: Pick<ProcessWager, 'execute'>,
    private readonly options: ConsumerOptions) {
    this.visibility = options.visibilitySeconds ?? 30;
    this.wait = options.waitSeconds ?? 20;
    this.attempts = options.maxReceiveCount ?? 5;
    this.retryMaximum = options.retryMaximumSeconds ?? 300;
    if (!Number.isInteger(this.visibility) || this.visibility < 2 || this.visibility > 43_200 ||
      !Number.isInteger(this.wait) || this.wait < 0 || this.wait > 20 ||
      !Number.isInteger(this.attempts) || this.attempts < 1 ||
      !Number.isInteger(this.retryMaximum) || this.retryMaximum < 1 || this.retryMaximum > 43_200) throw new Error('Invalid SQS consumer policy');
  }

  async run(signal: AbortSignal) {
    while (!signal.aborted) {
      try { await this.pollOnce(signal); }
      catch (error) {
        if (!signal.aborted) {
          withLogContext({ service: 'worker' }, () => logger.log('error', 'sqs_poll_failed', { code: this.code(error) }));
          await new Promise<void>((resolve) => {
            const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
            const timer = setTimeout(done, 1000); signal.addEventListener('abort', done, { once: true });
            if (signal.aborted) done();
          });
        }
      }
    }
  }

  async pollOnce(signal?: AbortSignal): Promise<PollResult> {
    if (this.polling) throw new Error('Only one poll may run per consumer instance');
    this.polling = true;
    try { return await withLogContext({ service: 'worker', source: 'sqs', correlationId: crypto.randomUUID() }, () => this.poll(signal)); }
    finally { this.polling = false; }
  }

  private async poll(signal?: AbortSignal): Promise<PollResult> {
    const response = await this.sqs.send(new ReceiveMessageCommand({ QueueUrl: this.options.inputQueueUrl,
      MaxNumberOfMessages: 1, WaitTimeSeconds: this.wait, VisibilityTimeout: this.visibility,
      MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'] }), signal ? { abortSignal: signal } : {});
    const message = response.Messages?.[0];
    if (!message) return 'empty';
    const receipt = new SqsReceipt(this.sqs, this.options.inputQueueUrl, message, this.visibility);
    this.receipt = receipt;
    let identifiers: Record<string, string> = { brokerMessageId: message.MessageId ?? 'unknown' };
    try {
      if (signal?.aborted) { await receipt.release(); return 'retry'; }
      const parsed = parseSqsWagerMessage(message.Body);
      identifiers = { ...identifiers, correlationId: parsed.correlationId, messageId: parsed.delivery.messageId,
        walletId: parsed.request.payload.walletId, providerId: parsed.request.payload.providerId };
      receipt.setLogFields(identifiers);
      const result = await withLogContext({ correlationId: parsed.correlationId, messageId: parsed.delivery.messageId,
        walletId: parsed.request.payload.walletId, providerId: parsed.request.payload.providerId },
      () => this.processor.execute(parsed.request.payload, parsed.request.idempotencyKey,
        { correlationId: parsed.correlationId, causationId: parsed.delivery.messageId, delivery: parsed.delivery }));
      identifiers.transactionId = result.transactionId;
      receipt.setLogFields(identifiers);
      await receipt.stopHeartbeat();
      if (receipt.abandoned) return 'retry';
      try {
        if (!await receipt.acknowledge()) return 'retry';
      } catch (error) {
        // The broker may already have deleted it. Do not create a DLQ copy of a committed outcome.
        logger.log('warn', 'sqs_ack_failed', { ...identifiers, code: this.code(error) });
        if (await receipt.retry(1).catch(() => false)) {
          metrics.retry('sqs'); logger.log('warn', 'retry_scheduled', { ...identifiers, stage: 'sqs' });
        }
        return 'retry';
      }
      logger.log('info', 'sqs_acknowledged', { ...identifiers, status: result.status, idempotentReplay: result.idempotentReplay });
      return 'acknowledged';
    } catch (error) {
      await receipt.stopHeartbeat();
      if (receipt.abandoned) return 'retry';
      const count = Number(message.Attributes?.ApproximateReceiveCount ?? '1');
      const permanent = (error instanceof ApplicationError || error instanceof DomainError) && PERMANENT_CODES.has(error.code);
      if (permanent || count >= this.attempts) {
        await this.deadLetter(message, permanent ? this.code(error) : 'RETRY_EXHAUSTED', identifiers);
        return await receipt.acknowledge() ? 'dlq' : 'retry';
      }
      if (await receipt.retry(Math.min(this.retryMaximum, 2 ** Math.min(Math.max(count - 1, 0), 9)))) {
        metrics.retry('sqs');
        logger.log('warn', 'retry_scheduled', { ...identifiers, stage: 'sqs', attempt: count, code: this.code(error) });
      }
      return 'retry';
    } finally { await receipt.stopHeartbeat(); this.receipt = undefined; }
  }

  async releaseInFlight() { await this.receipt?.release(); }
  private async deadLetter(message: Message, code: string, identifiers: Record<string, string>) {
    await this.sqs.send(new SendMessageCommand({ QueueUrl: this.options.dlqUrl, MessageBody: message.Body ?? 'null',
      MessageGroupId: message.Attributes?.MessageGroupId ?? 'invalid-message', MessageDeduplicationId: message.MessageId ?? crypto.randomUUID(),
      MessageAttributes: { FailureCode: { DataType: 'String', StringValue: code } } }), { requestTimeout: 5000 });
    logger.log('warn', 'dlq_send_confirmed', { ...identifiers, code });
    metrics.deadLetter(code);
  }
  private code(error: unknown): string {
    return safeErrorCode(error);
  }
}
