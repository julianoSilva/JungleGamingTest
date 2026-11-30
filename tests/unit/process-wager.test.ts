import { describe, expect, test } from 'bun:test';
import { ProcessWager } from '../../src/modules/wagering/application/process-wager';
import type { WagerProcessingState, WagerProcessingStore, WagerProcessingChanges } from '../../src/modules/wagering/application/wager-processing-store';
import type { PreparedWagerRequest } from '../../src/modules/wagering/application/wager-request';
import { submissionResponse } from '../../src/modules/wagering/application/processing-result';
import { Wallet } from '../../src/modules/wallets/domain/wallet';
import { WagerTransaction, type WagerKind, type WagerProps } from '../../src/modules/wagering/domain/wager-transaction';
import { Money } from '../../src/shared/domain/money';

const at = new Date('2026-01-01T00:00:00Z');
const playerId = '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1';
const walletId = '0192f291-27dd-7d3f-8071-5f8685deef37';
const money = (amount: string, currency = 'BRL') => Money.from({ amount, currency });
const context = { correlationId: 'correlation', causationId: 'message' };
const input = (kind: string, amount = '20', reference?: string) => ({
  providerId: 'provider-a', externalTransactionId: 'operation', playerId, walletId, roundId: 'round', gameId: 'game',
  kind, money: { amount, currency: 'BRL' }, ...(reference ? { referenceExternalTransactionId: reference } : {}),
});
function reference(kind: WagerKind = 'BET', overrides: Partial<WagerProps> = {}) {
  const props: WagerProps = { id: 'reference', providerId: 'provider-a', externalTransactionId: 'original',
    idempotencyKey: 'provider-a:original', payloadHash: 'a'.repeat(64), walletId, playerId,
    roundId: 'round', gameId: 'game', kind, money: money('20'), createdAt: at, ...overrides };
  return WagerTransaction.rehydrate({ ...props, status: 'PROCESSED', processedAt: at });
}

// Test adapter observes decisions only. It does not implement or claim database guarantees.
class DecisionStore implements WagerProcessingStore {
  calls = 0;
  request: PreparedWagerRequest | undefined;
  changes: WagerProcessingChanges | undefined;
  state: WagerProcessingState;
  constructor(balance = '100', ref: WagerTransaction | null = null, alreadyReversed = false) {
    this.state = { wallet: Wallet.open({ id: walletId, playerId, initialBalance: money(balance), at }),
      reference: ref, reversalAlreadyProcessed: alreadyReversed, now: at };
  }
  async run(request: PreparedWagerRequest, decide: (state: WagerProcessingState) => WagerProcessingChanges) {
    this.calls++;
    this.request = request;
    this.changes = decide(this.state);
    return submissionResponse(this.changes.result, false);
  }
}
const useCase = (store: WagerProcessingStore) => {
  let sequence = 0;
  return new ProcessWager(store, () => `generated-${++sequence}`);
};

describe('Shared wager use case decisions', () => {
  test.each([
    { kind: 'BET', ref: null, amount: '20', after: '80.00', direction: 'DEBIT' },
    { kind: 'WIN', ref: null, amount: '20', after: '120.00', direction: 'CREDIT' },
    { kind: 'WIN', ref: reference(), amount: '20', after: '120.00', direction: 'CREDIT' },
    { kind: 'REFUND', ref: reference(), amount: '20', after: '120.00', direction: 'CREDIT' },
    { kind: 'ROLLBACK', ref: reference(), amount: '20', after: '120.00', direction: 'CREDIT' },
    { kind: 'ROLLBACK', ref: reference('WIN'), amount: '20', after: '80.00', direction: 'DEBIT' },
    { kind: 'ROLLBACK', ref: reference('REFUND'), amount: '20', after: '80.00', direction: 'DEBIT' },
  ])('processes $kind with $direction movement %#', async ({ kind, ref, amount, after, direction }) => {
    const store = new DecisionStore('100', ref);
    const response = await useCase(store).execute(input(kind, amount, ref?.externalTransactionId), 'key', context);
    expect(response).toEqual({ transactionId: 'generated-1', status: 'PROCESSED', balance: { amount: after, currency: 'BRL' }, idempotentReplay: false });
    const changes = store.changes!;
    expect(changes.wallet.version).toBe(2); expect(changes.transaction.status).toBe('PROCESSED');
    expect(changes.ledger?.direction).toBe(direction); expect(changes.ledger?.isBalanced()).toBe(true);
    expect(changes.ledger?.balanceBefore.toString()).toBe('100.00');
    expect(changes.ledger?.balanceAfter.toString()).toBe(after);
    expect(changes.events.map((event) => event.eventType)).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
    expect(changes.events[1]!.payload).toHaveProperty('data.walletVersion', 2);
    expect(changes.transaction.referenceTransactionId).toBe(ref?.id);
    // The adapter's loaded aggregate is unchanged; only the returned copy is modified.
    expect(store.state.wallet!.balance.toString()).toBe('100.00');
    expect(store.state.wallet!.version).toBe(1);
  });
  test.each([false, true])('LOSS moves no money, including optional reference=%s', async (withReference) => {
    const store = new DecisionStore('100', withReference ? reference() : null);
    const response = await useCase(store).execute(input('LOSS', '0', withReference ? 'original' : undefined), 'key', context);
    expect(response.status).toBe('PROCESSED'); expect(response.balance.amount).toBe('100.00');
    expect(store.changes!.ledger).toBeUndefined(); expect(store.changes!.wallet.version).toBe(1);
    expect(store.changes!.wallet.updatedAt).toEqual(at);
    expect(store.changes!.events.map((event) => event.eventType)).toEqual(['WagerTransactionProcessed']);
  });
  test.each([
    { kind: 'BET', ref: null, code: 'INSUFFICIENT_FUNDS' },
    { kind: 'ROLLBACK', ref: reference('WIN'), code: 'REVERSAL_INSUFFICIENT_FUNDS' },
    { kind: 'ROLLBACK', ref: reference('REFUND'), code: 'REVERSAL_INSUFFICIENT_FUNDS' },
  ])('rejects $kind with $code and no ledger/balance event', async ({ kind, ref, code }) => {
    const store = new DecisionStore('10', ref);
    const response = await useCase(store).execute(input(kind, '20', ref?.externalTransactionId), 'key', context);
    expect(response).toHaveProperty('failureCode', code); expect(response.status).toBe('REJECTED');
    expect(response.balance.amount).toBe('10.00'); expect(store.changes!.wallet.version).toBe(1);
    expect(store.changes!.ledger).toBeUndefined();
    expect(store.changes!.events.map((event) => event.eventType)).toEqual(['WagerTransactionRejected']);
  });
  test.each(['WIN', 'REFUND', 'ROLLBACK'])('rejects %s credit overflow as BALANCE_LIMIT_EXCEEDED', async (kind) => {
    const ref = kind === 'WIN' ? null : reference();
    const store = new DecisionStore('999999999999999999.99', ref);
    const response = await useCase(store).execute(input(kind, '20', ref?.externalTransactionId), 'key', context);
    expect(response).toHaveProperty('failureCode', 'BALANCE_LIMIT_EXCEEDED');
    expect(response.balance.amount).toBe('999999999999999999.99'); expect(store.changes!.ledger).toBeUndefined();
    expect(store.changes!.wallet.version).toBe(1);
  });
  test.each(['WIN', 'LOSS', 'REFUND', 'ROLLBACK'])('missing %s reference waits with one retry plan', async (kind) => {
    const store = new DecisionStore();
    const response = await useCase(store).execute(input(kind, kind === 'LOSS' ? '0' : '20', 'original'), 'key', context);
    expect(response.status).toBe('PENDING_REFERENCE'); expect(response.balance.amount).toBe('100.00');
    expect(store.changes!.transaction.status).toBe('PENDING_REFERENCE'); expect(store.changes!.ledger).toBeUndefined();
    expect(store.changes!.wallet.version).toBe(1);
    expect(store.changes!.referenceRetry).toEqual({ attempts: 0,
      nextAttemptAt: new Date(at.getTime() + 1000), expiresAt: new Date(at.getTime() + 86_400_000) });
    expect(store.changes!.events.map((event) => event.eventType)).toEqual(['WagerTransactionPendingReference']);
  });
  test.each(['PENDING', 'PENDING_REFERENCE'] as const)('matching nonterminal reference %s waits', async (status) => {
    const ref = WagerTransaction.rehydrate({ id: 'ref', providerId: 'provider-a', externalTransactionId: 'original',
      idempotencyKey: 'ref-key', payloadHash: 'a'.repeat(64), walletId, playerId, roundId: 'round', gameId: 'game',
      kind: 'BET', money: money('20'), createdAt: at, status });
    const store = new DecisionStore('100', ref);
    expect((await useCase(store).execute(input('REFUND', '20', 'original'), 'key', context)).status).toBe('PENDING_REFERENCE');
  });
  test.each(['REJECTED', 'FAILED'] as const)('matching terminal reference %s is rejected rather than retried', async (status) => {
    const ref = reference();
    const terminal = WagerTransaction.rehydrate({ id: ref.id, providerId: ref.providerId, externalTransactionId: ref.externalTransactionId,
      idempotencyKey: ref.idempotencyKey, payloadHash: ref.payloadHash, walletId, playerId, roundId: 'round', gameId: 'game',
      kind: 'BET', money: money('20'), createdAt: at, status, failureCode: 'PERMANENT_INFRASTRUCTURE_FAILURE' });
    const store = new DecisionStore('100', terminal);
    const result = await useCase(store).execute(input('REFUND', '20', 'original'), 'key', context);
    expect(result).toHaveProperty('failureCode', 'REFERENCE_NOT_PROCESSED');
    expect(store.changes!.referenceRetry).toBeUndefined();
  });
  test.each([
    { playerId: crypto.randomUUID() }, { walletId: crypto.randomUUID() }, { providerId: 'other' }, { roundId: 'other' },
    { externalTransactionId: 'other' }, { money: money('20', 'USD') }, { money: money('19') }, { kind: 'WIN' as const },
  ])('rejects reference mismatches before considering reference state %#', async (override) => {
    const original = reference('BET', override);
    const store = new DecisionStore('100', original);
    const result = await useCase(store).execute(input('REFUND', '20', 'original'), 'key', context);
    expect(result).toHaveProperty('failureCode', 'REFERENCE_MISMATCH');
    expect(store.changes!.ledger).toBeUndefined(); expect(store.changes!.referenceRetry).toBeUndefined();
  });
  test('mismatched pending reference is rejected immediately, not scheduled', async () => {
    const ref = WagerTransaction.create({ id: 'ref', providerId: 'provider-a', externalTransactionId: 'original',
      idempotencyKey: 'ref-key', payloadHash: 'a'.repeat(64), walletId, playerId, roundId: 'other-round', gameId: 'game',
      kind: 'BET', money: money('20'), createdAt: at });
    const store = new DecisionStore('100', ref);
    expect(await useCase(store).execute(input('REFUND', '20', 'original'), 'key', context)).toHaveProperty('failureCode', 'REFERENCE_MISMATCH');
  });
  test.each(['REFUND', 'ROLLBACK'])('rejects another successful %s reversal', async (kind) => {
    const store = new DecisionStore('100', reference(), true);
    expect(await useCase(store).execute(input(kind, '20', 'original'), 'key', context)).toHaveProperty('failureCode', 'ALREADY_REVERSED');
    expect(store.changes!.ledger).toBeUndefined(); expect(store.changes!.wallet.version).toBe(1);
  });
  test('rejects invalid input before opening the store boundary', async () => {
    const store = new DecisionStore();
    expect(() => useCase(store).execute(input('OPENING'), 'key', context)).toThrow();
    expect(store.calls).toBe(0);
  });
  test('missing wallet, mismatched owner, and currency are preacceptance failures', async () => {
    const store = new DecisionStore(); const processor = useCase(store);
    store.state = { ...store.state, wallet: null };
    await expect(processor.execute(input('BET'), 'key', context)).rejects.toHaveProperty('code', 'WALLET_NOT_FOUND');
    store.state = { ...store.state, wallet: Wallet.open({ id: walletId, playerId: crypto.randomUUID(), initialBalance: money('100'), at }) };
    await expect(processor.execute(input('BET'), 'key', context)).rejects.toHaveProperty('code', 'INVALID_INPUT');
    store.state = { ...store.state, wallet: Wallet.open({ id: walletId, playerId, initialBalance: money('100', 'USD'), at }) };
    await expect(processor.execute(input('BET'), 'key', context)).rejects.toHaveProperty('code', 'CURRENCY_MISMATCH');
    expect(store.changes).toBeUndefined();
  });
  test('events preserve correlation/causation, timestamps, and normalized hash', async () => {
    const store = new DecisionStore();
    await useCase(store).execute(input('BET'), 'key', context);
    expect(store.changes!.transaction.payloadHash).toBe(store.request!.payloadHash);
    expect(store.changes!.transaction.money.toString()).toBe('20.00');
    for (const event of store.changes!.events) {
      expect(event.payload).toHaveProperty('correlationId', 'correlation');
      expect(event.payload).toHaveProperty('causationId', 'message');
      expect(event.payload).toHaveProperty('occurredAt', at.toISOString());
      expect(event.aggregateId).toBe(walletId); expect(event.publishedAt).toBeUndefined();
    }
  });
  test('storage and programming failures propagate instead of becoming business rejections', async () => {
    const failure = new Error('Infrastructure failure');
    const failingStore: WagerProcessingStore = { run: async () => { throw failure; } };
    await expect(useCase(failingStore).execute(input('BET'), 'key', context)).rejects.toBe(failure);
    const store = new DecisionStore(); let ids = 0;
    const processor = new ProcessWager(store, () => { if (++ids === 3) throw failure; return `id-${ids}`; });
    await expect(processor.execute(input('BET'), 'key', context)).rejects.toBe(failure);
    expect(store.state.wallet!.balance.toString()).toBe('100.00'); expect(store.changes).toBeUndefined();
  });
});
