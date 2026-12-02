import { describe, expect, test } from 'bun:test';
import { parseSqsWagerMessage } from '../../src/modules/wagering/interfaces/sqs-wager-message';

const message = {
  messageId: 'message-1', type: 'WagerTransactionRequested', occurredAt: '2026-01-01T00:00:00.000Z',
  data: { providerId: 'provider-a', externalTransactionId: 'bet-1', idempotencyKey: 'provider-a:bet-1',
    walletId: '0192f291-27dd-7d3f-8071-5f8685deef37', playerId: '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1',
    roundId: 'r', gameId: 'g', kind: 'BET', money: { amount: '20', currency: 'BRL' } },
};
describe('SQS envelope and persistent inbox identity', () => {
  test('normalizes business data and excludes envelope metadata from the inbox hash', () => {
    const original = parseSqsWagerMessage(JSON.stringify(message));
    const replay = parseSqsWagerMessage(JSON.stringify({ ...message, messageId: 'another-message',
      correlationId: 'new-context', occurredAt: '2026-02-01T00:00:00.000Z',
      data: { ...message.data, money: { currency: 'BRL', amount: '20.00' } } }));
    expect(replay.delivery.payloadHash).toBe(original.delivery.payloadHash);
    expect(replay.request.payloadHash).toBe(original.request.payloadHash);
    expect(original.delivery.consumerName).toBe('wager-transactions-v1');
    expect(original.delivery.messageId).toBe('message-1');
    expect(original.correlationId).toBe('message-1');
    expect(replay.correlationId).toBe('new-context');
  });
  test('includes the explicit key in inbox identity while excluding it from business identity', () => {
    const original = parseSqsWagerMessage(JSON.stringify(message));
    const changed = parseSqsWagerMessage(JSON.stringify({ ...message, data: { ...message.data, idempotencyKey: 'other-key' } }));
    expect(changed.delivery.payloadHash).not.toBe(original.delivery.payloadHash);
    expect(changed.request.payloadHash).toBe(original.request.payloadHash);
  });
  test.each([undefined, '', 'null', '[]', '{broken'])('rejects malformed JSON/envelope %#', (body) => {
    expect(() => parseSqsWagerMessage(body)).toThrow();
  });
  test.each([
    { messageId: '' }, { type: 'UnknownEvent' }, { occurredAt: '2026-02-30T00:00:00.000Z' },
    { occurredAt: 'invalid' }, { correlationId: '' }, { data: null }, { extra: true },
    { data: { ...message.data, idempotencyKey: undefined } }, { data: { ...message.data, kind: 'OPENING' } },
    { data: { ...message.data, providerId: '__internal__' } },
    { authorization: 'Bearer durable-secrets-are-forbidden' }, { accessToken: 'forbidden' },
    { data: { ...message.data, authorization: 'Bearer forbidden' } },
    { data: { ...message.data, accessToken: 'forbidden' } },
  ])('rejects invalid transport or business fields %#', (change) => {
    expect(() => parseSqsWagerMessage(JSON.stringify({ ...message, ...change }))).toThrow();
  });
});
