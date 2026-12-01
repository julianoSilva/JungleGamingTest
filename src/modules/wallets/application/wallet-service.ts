import { createHash } from 'node:crypto';
import { ApplicationError } from '../../../shared/application/application-error';
import { Money, type MoneyProps } from '../../../shared/domain/money';
import { OutboxMessage } from '../../../shared/domain/outbox-message';
import { WagerTransaction } from '../../wagering/domain/wager-transaction';
import { WalletBalanceChanged, WagerTransactionProcessed } from '../../wagering/domain/events';
import { Wallet } from '../domain/wallet';
import { WalletLedgerEntry } from '../domain/wallet-ledger-entry';
import type { WalletStore, OpeningRecords } from './wallet-store';

export class WalletService {
  constructor(private readonly store: WalletStore) {}

  async create(playerId: string, initialBalance: MoneyProps, correlationId?: string) {
    const balance = Money.from(initialBalance);
    const at = new Date();
    const wallet = Wallet.open({ id: crypto.randomUUID(), playerId, initialBalance: balance, at });
    const records: OpeningRecords = { wallet, events: [] };
    if (balance.isPositive()) {
      const transaction = WagerTransaction.opening({
        id: crypto.randomUUID(), providerId: '__internal__', externalTransactionId: wallet.id,
        idempotencyKey: `internal:opening:${wallet.id}`,
        // Internal opening only; external canonical payload hashing is a separate contract.
        payloadHash: createHash('sha256').update(JSON.stringify({ walletId: wallet.id, playerId, ...balance.toJSON() })).digest('hex'),
        walletId: wallet.id, playerId, roundId: wallet.id, gameId: 'wallet-opening', money: balance, createdAt: at,
      });
      transaction.markProcessed(undefined, at);
      const ledger = WalletLedgerEntry.create({ id: crypto.randomUUID(), walletId: wallet.id,
        transactionId: transaction.id, direction: 'CREDIT', money: balance,
        balanceBefore: Money.zero(wallet.currency), balanceAfter: balance, createdAt: at });
      const context = { aggregateId: wallet.id, correlationId: correlationId ?? wallet.id, causationId: transaction.id, occurredAt: at };
      records.transaction = transaction;
      records.ledger = ledger;
      records.events = [
        OutboxMessage.enqueue(WagerTransactionProcessed.create({ ...context, eventId: crypto.randomUUID(),
          data: { transactionId: transaction.id, walletId: wallet.id, providerId: transaction.providerId, balance: balance.toJSON() } })),
        OutboxMessage.enqueue(WalletBalanceChanged.create({ ...context, eventId: crypto.randomUUID(),
          data: { walletId: wallet.id, transactionId: transaction.id, direction: 'CREDIT', money: balance.toJSON(),
            balanceBefore: ledger.balanceBefore.toJSON(), balanceAfter: balance.toJSON(), walletVersion: 1 } })),
      ];
    }
    await this.store.create(records);
    return this.serialize(wallet);
  }

  async get(id: string) { return this.serialize(await this.requireWallet(id)); }

  async ledger(walletId: string, cursor: string | undefined, limit: number) {
    const afterId = cursor === undefined ? undefined : this.decodeCursor(cursor, walletId);
    await this.requireWallet(walletId);
    const entries = await this.store.ledger(walletId, afterId, limit + 1);
    const page = entries.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map((entry) => ({ id: entry.id, walletId: entry.walletId, transactionId: entry.transactionId,
        direction: entry.direction, money: entry.money.toJSON(), balanceBefore: entry.balanceBefore.toJSON(),
        balanceAfter: entry.balanceAfter.toJSON(), createdAt: entry.createdAt.toISOString() })),
      nextCursor: entries.length > limit && last
        ? Buffer.from(JSON.stringify({ v: 1, walletId, entryId: last.id })).toString('base64url') : null,
    };
  }
  private async requireWallet(id: string) {
    const wallet = await this.store.find(id);
    if (!wallet) throw new ApplicationError('WALLET_NOT_FOUND', 'Wallet not found');
    return wallet;
  }
  private serialize(wallet: Wallet) {
    return { id: wallet.id, playerId: wallet.playerId, balance: wallet.balance.toJSON(), version: wallet.version };
  }
  private decodeCursor(cursor: string, walletId: string): string {
    try {
      if (cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error();
      const decoded: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      if (!decoded || typeof decoded !== 'object') throw new Error();
      const value = decoded as Record<string, unknown>;
      if (value.v !== 1 || value.walletId !== walletId || typeof value.entryId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.entryId)) throw new Error();
      return value.entryId;
    } catch { throw new ApplicationError('INVALID_CURSOR', 'Invalid ledger cursor'); }
  }
}
