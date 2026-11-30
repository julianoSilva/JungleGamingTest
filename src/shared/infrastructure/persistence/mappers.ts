import { Wallet } from '../../../modules/wallets/domain/wallet';
import { WalletLedgerEntry } from '../../../modules/wallets/domain/wallet-ledger-entry';
import { WagerTransaction } from '../../../modules/wagering/domain/wager-transaction';
import { Money } from '../../domain/money';
import { InboxMessage } from '../../domain/inbox-message';
import { OutboxMessage } from '../../domain/outbox-message';
import type { WalletRecord, LedgerRecord, WagerRecord, InboxRecord, OutboxRecord } from './entities';

export function rehydrateWallet(row: WalletRecord): Wallet {
  return Wallet.rehydrate({ ...row, balance: Money.from({ amount: row.balance, currency: row.currency }) });
}
export function walletRecord(wallet: Wallet): WalletRecord {
  return { id: wallet.id, playerId: wallet.playerId, currency: wallet.currency, balance: wallet.balance.toString(),
    version: wallet.version, createdAt: wallet.createdAt, updatedAt: wallet.updatedAt };
}
export function rehydrateLedger(row: LedgerRecord): WalletLedgerEntry {
  return WalletLedgerEntry.rehydrate({ ...row,
    money: Money.from({ amount: row.amount, currency: row.currency }),
    balanceBefore: Money.from({ amount: row.balanceBefore, currency: row.currency }),
    balanceAfter: Money.from({ amount: row.balanceAfter, currency: row.currency }),
  });
}
export function ledgerRecord(entry: WalletLedgerEntry): LedgerRecord {
  return { id: entry.id, walletId: entry.walletId, transactionId: entry.transactionId, direction: entry.direction,
    amount: entry.money.toString(), currency: entry.money.currency, balanceBefore: entry.balanceBefore.toString(),
    balanceAfter: entry.balanceAfter.toString(), createdAt: entry.createdAt };
}
export function rehydrateWager(row: WagerRecord): WagerTransaction {
  const { referenceExternalTransactionId, referenceTransactionId, failureCode, processedAt, ...state } = row;
  return WagerTransaction.rehydrate({ ...state, money: Money.from({ amount: row.amount, currency: row.currency }),
    ...(referenceExternalTransactionId !== null ? { referenceExternalTransactionId } : {}),
    ...(referenceTransactionId !== null ? { referenceTransactionId } : {}),
    ...(failureCode !== null ? { failureCode } : {}), ...(processedAt !== null ? { processedAt } : {}),
  });
}
export function newWagerRecord(tx: WagerTransaction): WagerRecord {
  // Scheduling and transport results are application metadata, initialized by the insert mapper.
  return { id: tx.id, providerId: tx.providerId, externalTransactionId: tx.externalTransactionId,
    idempotencyKey: tx.idempotencyKey, payloadHash: tx.payloadHash, walletId: tx.walletId, playerId: tx.playerId,
    roundId: tx.roundId, gameId: tx.gameId, kind: tx.kind, amount: tx.money.toString(), currency: tx.money.currency,
    status: tx.status, referenceExternalTransactionId: tx.referenceExternalTransactionId ?? null,
    referenceTransactionId: tx.referenceTransactionId ?? null, failureCode: tx.failureCode ?? null,
    createdAt: tx.createdAt, processedAt: tx.processedAt ?? null,
    result: null, referenceAttempts: 0, nextAttemptAt: null, referenceExpiresAt: null };
}
export function rehydrateInbox(row: InboxRecord): InboxMessage {
  const { processedAt, ...state } = row;
  return InboxMessage.rehydrate({ ...state, ...(processedAt ? { processedAt } : {}) });
}
export function inboxRecord(message: InboxMessage): InboxRecord {
  return { messageId: message.messageId, consumerName: message.consumerName, payloadHash: message.payloadHash,
    receivedAt: message.receivedAt, processedAt: message.processedAt ?? null };
}
export function rehydrateOutbox(row: OutboxRecord): OutboxMessage {
  const { nextAttemptAt, publishedAt, ...state } = row;
  return OutboxMessage.rehydrate({ ...state,
    ...(nextAttemptAt ? { nextAttemptAt } : {}), ...(publishedAt ? { publishedAt } : {}) });
}
export function newOutboxRecord(message: OutboxMessage): OutboxRecord {
  return { id: message.id, aggregateId: message.aggregateId, eventType: message.eventType,
    payload: message.payload, occurredAt: message.occurredAt, attempts: message.attempts,
    nextAttemptAt: message.nextAttemptAt ?? null, publishedAt: message.publishedAt ?? null,
    leaseToken: null, leasedUntil: null };
}
