import { DecimalType, EntitySchema } from '@mikro-orm/core';
import type { WagerKind, WagerStatus } from '../../../modules/wagering/domain/wager-transaction';
import type { LedgerDirection } from '../../../modules/wallets/domain/wallet-ledger-entry';
import type { FailureCode } from '../../domain/domain-error';

// Persistence records deliberately contain no domain behavior. Amounts are always strings.
export interface WalletRecord {
  id: string; playerId: string; currency: string; balance: string; version: number;
  createdAt: Date; updatedAt: Date;
}
export interface WagerRecord {
  id: string; providerId: string; externalTransactionId: string; idempotencyKey: string; payloadHash: string;
  walletId: string; playerId: string; currency: string; roundId: string; gameId: string;
  kind: WagerKind; amount: string; status: WagerStatus;
  referenceExternalTransactionId: string | null; referenceTransactionId: string | null;
  failureCode: FailureCode | null; result: Record<string, unknown> | null;
  referenceAttempts: number; nextAttemptAt: Date | null; referenceExpiresAt: Date | null;
  createdAt: Date; processedAt: Date | null;
}
export interface LedgerRecord {
  id: string; walletId: string; transactionId: string; direction: LedgerDirection; amount: string;
  currency: string; balanceBefore: string; balanceAfter: string; createdAt: Date;
}
export interface InboxRecord {
  consumerName: string; messageId: string; payloadHash: string; receivedAt: Date; processedAt: Date | null;
}
export interface OutboxRecord {
  id: string; aggregateId: string; eventType: string; payload: Record<string, unknown>; occurredAt: Date;
  attempts: number; nextAttemptAt: Date | null; publishedAt: Date | null; leaseToken: string | null; leasedUntil: Date | null;
}

const uuid = { type: 'uuid' } as const;
const text = { type: 'text' } as const;
const timestamp = { type: 'datetime', columnType: 'timestamptz' } as const;
// SQL CHECKs enforce scale/range without the pre-validation rounding of numeric(20,2).
const money = { type: new DecimalType('string'), columnType: 'numeric' };
const hash = { type: 'string', columnType: 'char(64)' } as const;
const currency = { type: 'string', length: 3 } as const;

export const WalletEntity = new EntitySchema<WalletRecord>({
  name: 'WalletRecord', schema: 'wagering', tableName: 'wallets',
  properties: {
    id: { ...uuid, primary: true }, playerId: uuid, currency, balance: money,
    version: { type: 'integer' }, createdAt: timestamp, updatedAt: timestamp,
  },
});
export const WagerEntity = new EntitySchema<WagerRecord>({
  name: 'WagerRecord', schema: 'wagering', tableName: 'wager_transactions',
  properties: {
    id: { ...uuid, primary: true }, providerId: text, externalTransactionId: text, idempotencyKey: text,
    payloadHash: hash, walletId: uuid, playerId: uuid, currency, roundId: text, gameId: text,
    kind: text, amount: money, status: text,
    referenceExternalTransactionId: { ...text, nullable: true }, referenceTransactionId: { ...uuid, nullable: true },
    failureCode: { ...text, nullable: true }, result: { type: 'json', nullable: true },
    referenceAttempts: { type: 'integer' }, nextAttemptAt: { ...timestamp, nullable: true },
    referenceExpiresAt: { ...timestamp, nullable: true }, createdAt: timestamp, processedAt: { ...timestamp, nullable: true },
  },
});
export const LedgerEntity = new EntitySchema<LedgerRecord>({
  name: 'LedgerRecord', schema: 'wagering', tableName: 'wallet_ledger_entries',
  properties: {
    id: { ...uuid, primary: true }, walletId: uuid, transactionId: uuid, direction: text,
    amount: money, currency, balanceBefore: money, balanceAfter: money, createdAt: timestamp,
  },
});
export const InboxEntity = new EntitySchema<InboxRecord>({
  name: 'InboxRecord', schema: 'wagering', tableName: 'inbox_messages',
  properties: {
    consumerName: { ...text, primary: true }, messageId: { ...text, primary: true },
    payloadHash: hash, receivedAt: timestamp, processedAt: { ...timestamp, nullable: true },
  },
});
export const OutboxEntity = new EntitySchema<OutboxRecord>({
  name: 'OutboxRecord', schema: 'wagering', tableName: 'outbox_messages',
  properties: {
    id: { ...uuid, primary: true }, aggregateId: uuid, eventType: text, payload: { type: 'json' },
    occurredAt: timestamp, attempts: { type: 'integer' }, nextAttemptAt: { ...timestamp, nullable: true },
    publishedAt: { ...timestamp, nullable: true }, leaseToken: { ...uuid, nullable: true }, leasedUntil: { ...timestamp, nullable: true },
  },
});
export const entities = [WalletEntity, WagerEntity, LedgerEntity, InboxEntity, OutboxEntity];
