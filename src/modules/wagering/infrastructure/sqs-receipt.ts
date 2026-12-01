import { ChangeMessageVisibilityCommand, DeleteMessageCommand, type Message, type SQSClient } from '@aws-sdk/client-sqs';
import { logger, safeErrorCode } from '../../../shared/infrastructure/observability/logger';

/** Serializes heartbeat, acknowledgement, and release for one received message. */
export class SqsReceipt {
  private tail: Promise<void> = Promise.resolve();
  private released: Promise<void> | undefined;
  private stopped = false;
  private settled = false;
  private pulseRunning = false;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly handle: string;
  private logFields: Record<string, unknown> = {};
  setLogFields(fields: Record<string, unknown>) { this.logFields = { ...fields }; }
  constructor(private readonly sqs: SQSClient, private readonly queueUrl: string,
    private readonly message: Message, visibilitySeconds: number) {
    if (!message.ReceiptHandle) throw new Error('SQS did not return a receipt handle');
    this.handle = message.ReceiptHandle;
    this.timer = setInterval(() => {
      if (this.pulseRunning || this.stopped || this.settled) return;
      this.pulseRunning = true;
      void this.enqueue(() => this.visibility(visibilitySeconds)).catch((error) => {
        logger.log('warn', 'sqs_visibility_failed', { ...this.logFields, brokerMessageId: message.MessageId, code: safeErrorCode(error) });
      }).finally(() => { this.pulseRunning = false; });
    }, Math.max(1000, Math.floor(visibilitySeconds * 1000 / 3)));
  }
  get abandoned() { return this.stopped; }
  async stopHeartbeat() { clearInterval(this.timer); await this.tail; }
  async acknowledge(): Promise<boolean> {
    return this.enqueue(async () => {
      await this.sqs.send(new DeleteMessageCommand({ QueueUrl: this.queueUrl, ReceiptHandle: this.handle }), { requestTimeout: 5000 });
      this.settled = true;
    });
  }
  retry(seconds: number) { return this.enqueue(() => this.visibility(seconds)); }
  release(): Promise<void> {
    // Set synchronously: even work completing during an in-flight heartbeat cannot ack afterward.
    this.stopped = true; clearInterval(this.timer);
    this.released ??= this.enqueue(() => this.visibility(0), true).then(() => {});
    return this.released;
  }
  private enqueue(action: () => Promise<unknown>, allowAbandoned = false): Promise<boolean> {
    const result = this.tail.then(async () => {
      if (this.settled || (this.stopped && !allowAbandoned)) return false;
      await action(); return true;
    });
    this.tail = result.then(() => {}, () => {});
    return result;
  }
  private visibility(seconds: number) {
    return this.sqs.send(new ChangeMessageVisibilityCommand({ QueueUrl: this.queueUrl,
      ReceiptHandle: this.handle, VisibilityTimeout: seconds }), { requestTimeout: 5000 });
  }
}
