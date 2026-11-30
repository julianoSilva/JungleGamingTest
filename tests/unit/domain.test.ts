import { describe, expect, test } from 'bun:test';
import { Money } from '../../src/shared/domain/money';
import { Wallet } from '../../src/modules/wallets/domain/wallet';
import { WalletLedgerEntry } from '../../src/modules/wallets/domain/wallet-ledger-entry';
import { WagerTransaction, type WagerProps } from '../../src/modules/wagering/domain/wager-transaction';
import { InboxMessage } from '../../src/shared/domain/inbox-message';
import { OutboxMessage } from '../../src/shared/domain/outbox-message';
import { WagerTransactionProcessed } from '../../src/modules/wagering/domain/events';

const at = new Date('2026-01-01T00:00:00Z');
const money = (amount: string, currency = 'BRL') => Money.from({ amount, currency });
const props = (overrides: Partial<WagerProps> = {}): WagerProps => ({
  id: 'tx', providerId: 'provider', externalTransactionId: 'external', idempotencyKey: 'key',
  payloadHash: 'a'.repeat(64), walletId: 'wallet', playerId: 'player', roundId: 'round', gameId: 'game',
  kind: 'BET', money: money('20'), createdAt: at, ...overrides,
});

describe('Money', () => {
  test.each(['NaN', 'Infinity', '1e2', '', '-1', '-0', '1.001', ' 1', '01', '.5', '1.'])('rejects %j', (amount) => {
    expect(() => money(amount)).toThrow();
  });
  test('uses exact arithmetic and fixed decimal serialization without mutating inputs', () => {
    const original = money('0.10');
    expect(original.add(money('0.20')).toJSON()).toEqual({ amount: '0.30', currency: 'BRL' });
    expect(original.toString()).toBe('0.10');
    expect(money('1').subtract(money('2')).negate().equals(money('1'))).toBe(true);
    expect(Money.zero('BRL').isZero()).toBe(true);
  });
  test('preserves amounts beyond Number safe integer precision', () => {
    expect(money('9007199254740993.01').add(money('0.01')).toString()).toBe('9007199254740993.02');
    expect(() => money('999999999999999999.99').add(money('0.01'))).toThrow();
  });
  test('rejects unsupported currency codes and mixed-currency arithmetic', () => {
    expect(() => money('1', 'xyz')).toThrow();
    expect(() => money('1').add(money('1', 'USD'))).toThrow();
    expect(() => money('1').equals(money('1', 'USD'))).toThrow();
  });
});

describe('Wallet and ledger', () => {
  const open = () => Wallet.open({ id: 'wallet', playerId: 'player', initialBalance: money('100'), at });
  const movement = { entryId: 'entry', transactionId: 'tx', money: money('80'), at };
  test('debit produces a balanced ledger entry and increments the version', () => {
    const wallet = open();
    const entry = wallet.debit(movement);
    expect(wallet.balance.toString()).toBe('20.00');
    expect(wallet.version).toBe(2);
    expect(entry.direction).toBe('DEBIT');
    expect(entry.balanceBefore.toString()).toBe('100.00');
    expect(entry.isBalanced()).toBe(true);
    expect(Object.isFrozen(entry)).toBe(true);
  });
  test('failed debits leave balance and version unchanged and distinguish reversal failures', () => {
    const wallet = open();
    const tooMuch = { ...movement, money: money('101') };
    try { wallet.debit(tooMuch, true); throw new Error('Expected rejection'); }
    catch (error) { expect(error).toHaveProperty('code', 'REVERSAL_INSUFFICIENT_FUNDS'); }
    expect(wallet.balance.toString()).toBe('100.00');
    expect(wallet.version).toBe(1);
  });
  test('rejects currency mismatch, negative opening funds, and zero movements', () => {
    expect(() => open().credit({ ...movement, money: money('1', 'USD') })).toThrow();
    expect(() => open().credit({ ...movement, money: money('0') })).toThrow();
    expect(() => Wallet.open({ id: 'w', playerId: 'p', initialBalance: money('1').negate(), at })).toThrow();
  });
  test('credit records exact movement; dates are defensively copied', () => {
    const wallet = open();
    const entry = wallet.credit({ ...movement, money: money('0.01') });
    expect(wallet.balance.toString()).toBe('100.01');
    entry.createdAt.setFullYear(2000);
    wallet.createdAt.setFullYear(2000);
    expect(entry.createdAt.getUTCFullYear()).toBe(2026);
    expect(wallet.createdAt.getUTCFullYear()).toBe(2026);
  });
  test('factory rejects unbalanced entries while rehydration does not rerun transitions', () => {
    const state = { id: 'e', walletId: 'w', transactionId: 't', direction: 'CREDIT' as const,
      money: money('2'), balanceBefore: money('0'), balanceAfter: money('1'), createdAt: at };
    expect(() => WalletLedgerEntry.create(state)).toThrow();
    expect(WalletLedgerEntry.rehydrate(state).isBalanced()).toBe(false);
  });
});

describe('WagerTransaction', () => {
  const bet = () => {
    const tx = WagerTransaction.create(props()); tx.markProcessed(undefined, at); return tx;
  };
  test.each(['BET', 'WIN', 'LOSS'] as const)('%s processes with expected balance behavior', (kind) => {
    const tx = WagerTransaction.create(props({ kind, money: money(kind === 'LOSS' ? '0' : '20') }));
    expect(tx.affectsBalance()).toBe(kind !== 'LOSS');
    tx.markProcessed(undefined, at);
    expect(tx.status).toBe('PROCESSED');
    expect(() => tx.reject('INVALID_TRANSACTION')).toThrow();
  });
  test.each(['REFUND', 'ROLLBACK'] as const)('%s requires a full matching processed reference', (kind) => {
    expect(() => WagerTransaction.create(props({ kind }))).toThrow();
    const tx = WagerTransaction.create(props({ kind, id: 'reversal', referenceExternalTransactionId: 'external' }));
    tx.markPendingReference();
    expect(tx.status).toBe('PENDING_REFERENCE');
    expect(tx.ledgerDirectionFor(bet())).toBe('CREDIT');
    tx.markProcessed(bet(), at);
    expect(tx.referenceTransactionId).toBe('tx');
  });
  test('rollback of a WIN debits and validates amounts, ownership, kind, and status', () => {
    const win = WagerTransaction.create(props({ kind: 'WIN' })); win.markProcessed(undefined, at);
    const reversal = WagerTransaction.create(props({ id: 'reversal', kind: 'ROLLBACK', referenceExternalTransactionId: 'external' }));
    expect(reversal.ledgerDirectionFor(win)).toBe('DEBIT');
    for (const override of [{ money: money('10') }, { playerId: 'other' }, { roundId: 'other' }, { providerId: 'other' }]) {
      const invalid = WagerTransaction.create(props({ ...override })); invalid.markProcessed(undefined, at);
      expect(() => reversal.validateReference(invalid)).toThrow();
    }
    expect(() => reversal.validateReference(WagerTransaction.create(props()))).toThrow();
    const refund = WagerTransaction.create(props({ id: 'refund', kind: 'REFUND', referenceExternalTransactionId: 'external' }));
    expect(() => refund.validateReference(win)).toThrow();
  });
  test('guards internal OPENING, zero financial amounts, and nonzero LOSS', () => {
    expect(() => WagerTransaction.create(props({ kind: 'OPENING' }))).toThrow();
    expect(() => WagerTransaction.create(props({ money: money('0') }))).toThrow();
    expect(() => WagerTransaction.create(props({ kind: 'LOSS' }))).toThrow();
    expect(WagerTransaction.opening(props()).kind).toBe('OPENING');
  });
  test('all terminal states reject transitions; pending-reference supports expiry', () => {
    const tx = WagerTransaction.create(props({ kind: 'REFUND', referenceExternalTransactionId: 'external' }));
    tx.markPendingReference(); tx.reject('REFERENCE_EXPIRED');
    expect(tx.failureCode).toBe('REFERENCE_EXPIRED');
    expect(() => tx.markPendingReference()).toThrow();
    const failed = WagerTransaction.create(props()); failed.fail('PERMANENT_INFRASTRUCTURE_FAILURE');
    expect(() => failed.markProcessed(undefined, at)).toThrow();
    expect(bet().matchesPayload('a'.repeat(64))).toBe(true);
    expect(bet().matchesPayload('b'.repeat(64))).toBe(false);
  });
});

describe('Inbox and outbox', () => {
  test('inbox processing is explicit and protected from date mutation', () => {
    const inbox = InboxMessage.receive({ messageId: 'm', consumerName: 'c', payloadHash: 'a'.repeat(64), receivedAt: at });
    expect(inbox.isProcessed()).toBe(false);
    inbox.markProcessed(at);
    expect(() => inbox.markProcessed(at)).toThrow();
    inbox.processedAt!.setFullYear(2000);
    expect(inbox.processedAt).toEqual(at);
  });
  test('events carry versioned JSON, isolate payloads, and retry with capped backoff', () => {
    const data = { transactionId: 'tx', walletId: 'wallet', providerId: 'provider', balance: money('100').toJSON() };
    const event = WagerTransactionProcessed.create({ eventId: 'e', aggregateId: 'wallet', correlationId: 'c', occurredAt: at, data });
    data.balance.amount = '999.00';
    expect(event.toJSON().data.balance.amount).toBe('100.00');
    expect(event.toJSON()).toHaveProperty('version', 1);
    const outbox = OutboxMessage.enqueue(event);
    outbox.scheduleRetry(at);
    expect(outbox.isDue(at)).toBe(false);
    expect(outbox.isDue(new Date(at.getTime() + 1000))).toBe(true);
    for (let index = 0; index < 20; index++) outbox.scheduleRetry(at);
    expect(outbox.nextAttemptAt!.getTime() - at.getTime()).toBe(300_000);
    outbox.markPublished(at);
    expect(outbox.isPending()).toBe(false);
    expect(() => outbox.scheduleRetry(at)).toThrow();
  });
});
