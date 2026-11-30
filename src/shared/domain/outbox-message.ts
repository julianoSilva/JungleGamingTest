import type { IntegrationEvent } from './integration-event';

export interface OutboxState {
  id: string; aggregateId: string; eventType: string; payload: Record<string, unknown>;
  occurredAt: Date; attempts: number; nextAttemptAt?: Date; publishedAt?: Date;
}
export class OutboxMessage {
  private constructor(private state: OutboxState) {}
  static enqueue(event: IntegrationEvent<object>): OutboxMessage {
    return OutboxMessage.rehydrate({ id: event.eventId, aggregateId: event.aggregateId, eventType: event.eventType,
      payload: event.toJSON(), occurredAt: event.occurredAt, attempts: 0 });
  }
  static rehydrate(state: OutboxState): OutboxMessage { return new OutboxMessage(structuredClone(state)); }
  get id() { return this.state.id; }
  get aggregateId() { return this.state.aggregateId; }
  get eventType() { return this.state.eventType; }
  get payload(): Readonly<Record<string, unknown>> { return structuredClone(this.state.payload); }
  get occurredAt() { return new Date(this.state.occurredAt); }
  get attempts() { return this.state.attempts; }
  get nextAttemptAt() { return this.state.nextAttemptAt ? new Date(this.state.nextAttemptAt) : undefined; }
  get publishedAt() { return this.state.publishedAt ? new Date(this.state.publishedAt) : undefined; }
  isPending() { return !this.state.publishedAt; }
  isDue(now: Date) { return this.isPending() && (!this.state.nextAttemptAt || this.state.nextAttemptAt <= now); }
  markPublished(at: Date): void {
    this.assertPending(); this.state = { ...this.state, publishedAt: new Date(at) };
  }
  scheduleRetry(now: Date): void {
    this.assertPending();
    const delay = Math.min(300_000, 1000 * 2 ** Math.min(this.state.attempts, 9));
    this.state = { ...this.state, attempts: this.state.attempts + 1, nextAttemptAt: new Date(now.getTime() + delay) };
  }
  private assertPending() { if (!this.isPending()) throw new Error('Published outbox message cannot transition'); }
}
