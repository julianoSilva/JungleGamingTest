export interface InboxState {
  messageId: string; consumerName: string; payloadHash: string; receivedAt: Date; processedAt?: Date;
}
export class InboxMessage {
  private constructor(private state: InboxState) {}
  static receive(props: Omit<InboxState, 'processedAt'>): InboxMessage { return InboxMessage.rehydrate(props); }
  static rehydrate(state: InboxState): InboxMessage {
    return new InboxMessage({ ...state, receivedAt: new Date(state.receivedAt),
      ...(state.processedAt ? { processedAt: new Date(state.processedAt) } : {}) });
  }
  get messageId() { return this.state.messageId; }
  get consumerName() { return this.state.consumerName; }
  get payloadHash() { return this.state.payloadHash; }
  get receivedAt() { return new Date(this.state.receivedAt); }
  get processedAt() { return this.state.processedAt ? new Date(this.state.processedAt) : undefined; }
  isProcessed() { return !!this.state.processedAt; }
  markProcessed(at: Date): void {
    if (this.isProcessed()) throw new Error('Inbox message is already processed');
    this.state = { ...this.state, processedAt: new Date(at) };
  }
}
