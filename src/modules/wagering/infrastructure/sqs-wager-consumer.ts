import { ChangeMessageVisibilityCommand, DeleteMessageCommand, ReceiveMessageCommand, SendMessageCommand,
  type Message, type SQSClient } from '@aws-sdk/client-sqs';
import { ApplicationError } from '../../../shared/application/application-error';
import { DomainError } from '../../../shared/domain/domain-error';
import type { ProcessWager } from '../application/process-wager';
import { parseSqsWagerMessage } from '../interfaces/sqs-wager-message';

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
  private receipt: string | undefined;
  private stopVisibility: (() => Promise<void>) | undefined;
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
          console.error(JSON.stringify({ event: 'sqs_poll_failure', code: this.code(error) }));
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
    const response = await this.sqs.send(new ReceiveMessageCommand({ QueueUrl: this.options.inputQueueUrl,
      MaxNumberOfMessages: 1, WaitTimeSeconds: this.wait, VisibilityTimeout: this.visibility,
      MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'] }), signal ? { abortSignal: signal } : {});
    const message = response.Messages?.[0];
    if (!message) return 'empty';
    if (!message.ReceiptHandle) throw new Error('SQS did not return a receipt handle');
    this.receipt = message.ReceiptHandle;
    if (signal?.aborted) { await this.releaseInFlight(); this.receipt = undefined; return 'retry'; }
    let heartbeat: Promise<unknown> | undefined;
    const timer = setInterval(() => {
      if (!heartbeat) heartbeat = this.visibilityFor(message.ReceiptHandle!, this.visibility)
        .catch((error) => console.error(JSON.stringify({ event: 'sqs_visibility_failure', code: this.code(error), brokerMessageId: message.MessageId })))
        .finally(() => { heartbeat = undefined; });
    }, Math.max(1000, Math.floor(this.visibility * 1000 / 3)));
    const stopHeartbeat = async () => { clearInterval(timer); await heartbeat; };
    this.stopVisibility = stopHeartbeat;
    let identifiers: Record<string, string> = { brokerMessageId: message.MessageId ?? 'unknown' };
    try {
      const parsed = parseSqsWagerMessage(message.Body);
      identifiers = { ...identifiers, correlationId: parsed.correlationId, messageId: parsed.delivery.messageId,
        walletId: parsed.request.payload.walletId, providerId: parsed.request.payload.providerId };
      const result = await this.processor.execute(parsed.request.payload, parsed.request.idempotencyKey,
        { correlationId: parsed.correlationId, causationId: parsed.delivery.messageId, delivery: parsed.delivery });
      await stopHeartbeat();
      await this.ack(message);
      console.info(JSON.stringify({ event: 'sqs_acknowledged', ...identifiers, transactionId: result.transactionId,
        status: result.status, idempotentReplay: result.idempotentReplay }));
      return 'acknowledged';
    } catch (error) {
      await stopHeartbeat();
      const count = Number(message.Attributes?.ApproximateReceiveCount ?? '1');
      const permanent = (error instanceof ApplicationError || error instanceof DomainError) && PERMANENT_CODES.has(error.code);
      if (permanent || count >= this.attempts) {
        await this.deadLetter(message, permanent ? this.code(error) : 'RETRY_EXHAUSTED', identifiers);
        await this.ack(message);
        return 'dlq';
      }
      await this.visibilityFor(message.ReceiptHandle, Math.min(this.retryMaximum, 2 ** Math.min(Math.max(count - 1, 0), 9)));
      console.warn(JSON.stringify({ event: 'sqs_retry', ...identifiers, attempt: count, code: this.code(error) }));
      return 'retry';
    } finally { await stopHeartbeat(); this.stopVisibility = undefined; this.receipt = undefined; }
  }

  async releaseInFlight() { await this.stopVisibility?.(); if (this.receipt) await this.visibilityFor(this.receipt, 0); }
  private visibilityFor(receipt: string, seconds: number) {
    return this.sqs.send(new ChangeMessageVisibilityCommand({ QueueUrl: this.options.inputQueueUrl, ReceiptHandle: receipt, VisibilityTimeout: seconds }), { requestTimeout: 5000 });
  }
  private ack(message: Message) {
    return this.sqs.send(new DeleteMessageCommand({ QueueUrl: this.options.inputQueueUrl, ReceiptHandle: message.ReceiptHandle! }), { requestTimeout: 5000 });
  }
  private async deadLetter(message: Message, code: string, identifiers: Record<string, string>) {
    await this.sqs.send(new SendMessageCommand({ QueueUrl: this.options.dlqUrl, MessageBody: message.Body ?? 'null',
      MessageGroupId: message.Attributes?.MessageGroupId ?? 'invalid-message', MessageDeduplicationId: message.MessageId ?? crypto.randomUUID(),
      MessageAttributes: { FailureCode: { DataType: 'String', StringValue: code } } }), { requestTimeout: 5000 });
    console.warn(JSON.stringify({ event: 'sqs_dlq', ...identifiers, code }));
  }
  private code(error: unknown): string {
    return error instanceof ApplicationError || error instanceof DomainError ? error.code :
      error instanceof Error ? error.name : 'UNKNOWN_ERROR';
  }
}
