import { describe, expect, test } from 'bun:test';
import { canonicalWagerPayload, PAYLOAD_HASH_VERSION, prepareWagerRequest } from '../../src/modules/wagering/application/wager-request';
import { submissionResponse, type ProcessingResult } from '../../src/modules/wagering/application/processing-result';
import { planReferenceRetry, REFERENCE_RETRY_POLICY } from '../../src/modules/wagering/application/reference-retry-policy';
import { SUBMISSION_HTTP_STATUS, WAGER_ERROR_HTTP_STATUS } from '../../src/modules/wagering/interfaces/wager-http-contract';

const input = {
  providerId: 'provider-a', externalTransactionId: 'transaction-123',
  playerId: '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1', walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
  roundId: 'round-987', gameId: 'fortune-chimp', kind: 'BET', money: { amount: '25.00', currency: 'BRL' },
};
const key = 'provider-a:transaction-123';

describe('Wager input and canonical hashing contract v1', () => {
  test('matches a fixed canonical JSON and SHA-256 vector', () => {
    const request = prepareWagerRequest(input, key);
    expect(PAYLOAD_HASH_VERSION).toBe(1);
    expect(canonicalWagerPayload(request.payload)).toBe('{"externalTransactionId":"transaction-123","gameId":"fortune-chimp","kind":"BET","money":{"amount":"25.00","currency":"BRL"},"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","providerId":"provider-a","roundId":"round-987","walletId":"0192f291-27dd-7d3f-8071-5f8685deef37"}');
    expect(request.payloadHash).toBe('629836932b79106b99523d06a1e7fa80689b0ea1e1c47aa3f0a5a2c87d0c4344');
  });
  test('normalizes key order, nested key order, equivalent money, and UUID casing', () => {
    const reordered = Object.fromEntries(Object.entries(input).reverse());
    const original = prepareWagerRequest(input, key);
    const changed = prepareWagerRequest({ ...reordered, playerId: input.playerId.toUpperCase(),
      walletId: input.walletId.toUpperCase(), money: { currency: 'BRL', amount: '25' } }, key);
    expect(changed.payloadHash).toBe(original.payloadHash);
    expect(changed.payload).toEqual(original.payload);
  });
  test('excludes the separate key from the hash without deriving a missing key', () => {
    expect(prepareWagerRequest(input, 'different-key').payloadHash).toBe(prepareWagerRequest(input, key).payloadHash);
    expect(() => prepareWagerRequest(input, undefined)).toThrow();
  });
  test.each([
    { providerId: 'provider-b' }, { externalTransactionId: 'another' }, { roundId: 'another' }, { gameId: 'another' },
    { walletId: '0192f291-27dd-7d3f-8071-5f8685deef38' }, { playerId: '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a2' },
    { kind: 'WIN' }, { money: { amount: '25.01', currency: 'BRL' } },
  ])('changes the hash for business-field changes %#', (change) => {
    expect(prepareWagerRequest({ ...input, ...change }, key).payloadHash).not.toBe(prepareWagerRequest(input, key).payloadHash);
  });
  test('includes supplied reference IDs and keeps provider identifiers case sensitive', () => {
    const win = { ...input, kind: 'WIN' };
    expect(prepareWagerRequest({ ...win, referenceExternalTransactionId: 'bet-1' }, key).payloadHash)
      .not.toBe(prepareWagerRequest(win, key).payloadHash);
    expect(prepareWagerRequest({ ...win, referenceExternalTransactionId: 'bet-1' }, key).payloadHash)
      .not.toBe(prepareWagerRequest({ ...win, referenceExternalTransactionId: 'bet-2' }, key).payloadHash);
    expect(prepareWagerRequest({ ...input, providerId: 'Provider-a' }, key).payloadHash)
      .not.toBe(prepareWagerRequest(input, key).payloadHash);
  });
  test('freezes normalized business data and does not freeze or retain input references', () => {
    const original = structuredClone(input); const request = prepareWagerRequest(original, key);
    original.money.amount = '99';
    expect(request.payload.money.amount).toBe('25.00');
    expect(Object.isFrozen(request)).toBe(true);
    expect(Object.isFrozen(request.payload)).toBe(true);
    expect(Object.isFrozen(request.payload.money)).toBe(true);
  });
  test.each(['', ' ', ' key', 'key\n', 'a'.repeat(201), 'internal:opening:test', undefined, ['key'], 123].map((value) => ({ value })))('rejects invalid key %#', ({ value }) => {
    expect(() => prepareWagerRequest(input, value)).toThrow();
  });
  test.each([
    { providerId: '__internal__' }, { providerId: '' }, { providerId: 'a'.repeat(65) },
    { externalTransactionId: 'contains spaces' }, { playerId: 'bad-uuid' },
    { kind: 'OPENING' }, { kind: 'UNKNOWN' }, { kind: 'REFUND' }, { kind: 'ROLLBACK' },
    { referenceExternalTransactionId: 'bet-1' }, { kind: 'WIN', referenceExternalTransactionId: input.externalTransactionId },
    { kind: 'WIN', referenceExternalTransactionId: null }, { kind: 'WIN', referenceExternalTransactionId: '' },
    { kind: 'WIN', referenceExternalTransactionId: undefined }, { kind: 'LOSS' },
    { money: { amount: '0', currency: 'BRL' } }, { money: { amount: '25.001', currency: 'BRL' } },
    { money: { amount: '-25', currency: 'BRL' } }, { money: { amount: '2.5e1', currency: 'BRL' } },
    { money: { amount: 25, currency: 'BRL' } }, { money: { amount: '25', currency: 'USD' } },
    { money: { amount: '25', currency: 'BRL', metadata: 'extra' } },
    { messageId: 'transport-metadata' }, { idempotencyKey: key }, { occurredAt: new Date().toISOString() },
  ])('rejects malformed or ambiguous business input %#', (change) => {
    expect(() => prepareWagerRequest({ ...input, ...change }, key)).toThrow();
  });
  test.each(['REFUND', 'ROLLBACK', 'WIN', 'LOSS'])('accepts a valid referenced %s', (kind) => {
    expect(prepareWagerRequest({ ...input, kind, money: { amount: kind === 'LOSS' ? '0' : '25', currency: 'BRL' },
      referenceExternalTransactionId: 'bet-1' }, key).payload.referenceExternalTransactionId).toBe('bet-1');
  });
});

describe('Saved result and HTTP contract', () => {
  test('replay uses a detached copy of the saved balance and changes only the replay flag', () => {
    const saved: ProcessingResult = { transactionId: 'tx', status: 'PROCESSED', balance: { amount: '75.00', currency: 'BRL' } };
    const first = submissionResponse(saved, false); const replay = submissionResponse(saved, true);
    expect(replay).toEqual({ ...first, idempotentReplay: true });
    expect(replay.balance).not.toBe(saved.balance);
    expect(saved).not.toHaveProperty('idempotentReplay');
  });
  test('preserves rejection and permanent failure outcomes on replay', () => {
    const rejected: ProcessingResult = { transactionId: 'tx', status: 'REJECTED',
      balance: { amount: '0.00', currency: 'BRL' }, failureCode: 'INSUFFICIENT_FUNDS' };
    expect(submissionResponse(rejected, true)).toHaveProperty('failureCode', 'INSUFFICIENT_FUNDS');
    const failed: ProcessingResult = { ...rejected, status: 'FAILED', failureCode: 'PERMANENT_INFRASTRUCTURE_FAILURE' };
    expect(submissionResponse(failed, true)).toHaveProperty('status', 'FAILED');
  });
  test('distinguishes all submission categories and invalid programming transitions', () => {
    expect(SUBMISSION_HTTP_STATUS.PROCESSED).toBe(200);
    expect(SUBMISSION_HTTP_STATUS.PENDING).toBe(202);
    expect(SUBMISSION_HTTP_STATUS.PENDING_REFERENCE).toBe(202);
    expect(SUBMISSION_HTTP_STATUS.REJECTED).toBe(422);
    expect(SUBMISSION_HTTP_STATUS.FAILED).toBe(500);
    expect(WAGER_ERROR_HTTP_STATUS.INVALID_INPUT).toBe(400);
    expect(WAGER_ERROR_HTTP_STATUS.IDEMPOTENCY_CONFLICT).toBe(409);
    expect(WAGER_ERROR_HTTP_STATUS.EXTERNAL_TRANSACTION_CONFLICT).toBe(409);
    expect(WAGER_ERROR_HTTP_STATUS.TRANSACTION_NOT_FOUND).toBe(404);
    expect(WAGER_ERROR_HTTP_STATUS.STORAGE_UNAVAILABLE).toBe(503);
    expect(WAGER_ERROR_HTTP_STATUS.INVALID_TRANSACTION_STATE).toBe(500);
  });
});

describe('Reference retry contract', () => {
  const accepted = new Date('2026-01-01T00:00:00Z');
  test.each([[0, 1000], [1, 2000], [2, 4000], [8, 256_000], [9, 300_000], [100, 300_000]])('backs off after %i worker checks', (attempts, delay) => {
    const now = new Date(accepted.getTime() + 1000);
    const decision = planReferenceRetry(accepted, attempts, now);
    expect(decision.action).toBe('WAIT');
    if (decision.action === 'WAIT') expect(decision.nextAttemptAt.getTime() - now.getTime()).toBe(delay);
  });
  test('uses an absolute deadline and caps the last retry at expiry', () => {
    const expires = accepted.getTime() + REFERENCE_RETRY_POLICY.ttlMs;
    const decision = planReferenceRetry(accepted, 100, new Date(expires - 1));
    expect(decision.action).toBe('WAIT');
    if (decision.action === 'WAIT') {
      expect(decision.nextAttemptAt.getTime()).toBe(expires);
      expect(decision.expiresAt.getTime()).toBe(expires);
    }
    expect(planReferenceRetry(accepted, 0, new Date(expires))).toEqual({ action: 'REJECT', failureCode: 'REFERENCE_EXPIRED' });
    expect(planReferenceRetry(accepted, 100, new Date(expires + 1000))).toEqual({ action: 'REJECT', failureCode: 'REFERENCE_EXPIRED' });
  });
  test('rejects invalid scheduling state instead of hiding programming errors', () => {
    for (const attempts of [-1, 0.1, Infinity, NaN]) expect(() => planReferenceRetry(accepted, attempts, accepted)).toThrow();
    expect(() => planReferenceRetry(new Date('invalid'), 0, accepted)).toThrow();
    expect(() => planReferenceRetry(accepted, 0, new Date(accepted.getTime() - 1))).toThrow();
  });
});
