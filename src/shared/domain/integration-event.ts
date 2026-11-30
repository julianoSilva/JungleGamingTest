export interface IntegrationEventProps<T> {
  eventId: string; aggregateId: string; correlationId: string; causationId?: string; occurredAt: Date; data: T;
}
// Clone on construction and serialization so callers cannot mutate persisted event data.
export abstract class IntegrationEvent<T extends object> {
  abstract readonly eventType: string;
  abstract readonly version: number;
  private readonly props: IntegrationEventProps<T>;
  protected constructor(props: IntegrationEventProps<T>) { this.props = structuredClone(props); }
  get eventId() { return this.props.eventId; }
  get aggregateId() { return this.props.aggregateId; }
  get correlationId() { return this.props.correlationId; }
  get causationId() { return this.props.causationId; }
  get occurredAt() { return new Date(this.props.occurredAt); }
  get data(): Readonly<T> { return structuredClone(this.props.data); }
  toJSON() {
    return { ...structuredClone(this.props), eventType: this.eventType, version: this.version,
      occurredAt: this.props.occurredAt.toISOString() };
  }
}
