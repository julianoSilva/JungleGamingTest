import { IsolationLevel, LockMode } from '@mikro-orm/core';
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql';
import { ApplicationError } from '../../../shared/application/application-error';
import { DomainError } from '../../../shared/domain/domain-error';
import { Money } from '../../../shared/domain/money';
import { databaseErrorCode, isRetryableTransactionError, throwStorageError } from '../../../shared/infrastructure/persistence/database-errors';
import { WalletEntity, WagerEntity, LedgerEntity, OutboxEntity, InboxEntity, type WagerRecord } from '../../../shared/infrastructure/persistence/entities';
import { walletRecord, rehydrateWallet, rehydrateWager, newWagerRecord, ledgerRecord, newOutboxRecord } from '../../../shared/infrastructure/persistence/mappers';
import type { PreparedWagerRequest } from '../application/wager-request';
import { submissionResponse, WAGER_REJECTION_CODES, type ProcessingResult, type SubmissionResponse } from '../application/processing-result';
import type { InboxDelivery, WagerProcessingStore, WagerProcessingChanges, WagerProcessingState } from '../application/wager-processing-store';

const MAX_TRANSACTION_ATTEMPTS = 3;
const IDENTITY_CONSTRAINTS = new Set([
  'wager_transactions_idempotency_key_key', 'wager_transactions_provider_id_external_transaction_id_key',
]);

/** Shared PostgreSQL adapter; HTTP and SQS transport modules are added separately. */
export class PostgresWagerProcessingStore implements WagerProcessingStore {
  constructor(private readonly orm: MikroORM) {}

  async run(request: PreparedWagerRequest, decide: (state: WagerProcessingState) => WagerProcessingChanges, delivery?: InboxDelivery) {
    for (let attempt = 1; attempt <= MAX_TRANSACTION_ATTEMPTS; attempt++) {
      try {
        // A fresh identity map on every attempt prevents using state from a rolled-back transaction.
        return await this.orm.em.fork().transactional(async (em) => {
          await em.execute("SET LOCAL lock_timeout = '2s'");
          await em.execute("SET LOCAL statement_timeout = '10s'");
          await em.execute("SET LOCAL application_name = 'wager-processor'");
          const processedInbox = await this.claimInbox(em, delivery);
          const replay = await this.resolveExisting(em, request);
          if (replay) return this.finishInbox(em, replay, delivery);
          if (processedInbox) throw new ApplicationError('STORAGE_FAILURE', 'Processed inbox has no matching transaction');
          const row = await em.findOne(WalletEntity, { id: request.payload.walletId }, { lockMode: LockMode.PESSIMISTIC_WRITE });
          // A same-wallet winner may have committed while this request waited for the lock.
          const winner = await this.resolveExisting(em, request);
          if (winner) return this.finishInbox(em, winner, delivery);

          const reference = request.payload.referenceExternalTransactionId === undefined ? null :
            await em.findOne(WagerEntity, { providerId: request.payload.providerId,
              externalTransactionId: request.payload.referenceExternalTransactionId });
          const isReversal = request.payload.kind === 'REFUND' || request.payload.kind === 'ROLLBACK';
          const reversalAlreadyProcessed = !!(reference && isReversal && await em.findOne(WagerEntity, {
            referenceTransactionId: reference.id, kind: request.payload.kind, status: 'PROCESSED',
          }));
          const [clock] = await em.execute<{ now: string }[]>('SELECT clock_timestamp() AS now');
          if (!clock) throw new Error('Database clock did not return a timestamp');
          // Raw MikroORM queries return timestamptz text, unlike mapped Date properties.
          const now = new Date(clock.now);
          if (!Number.isFinite(now.getTime())) throw new Error('Database clock returned an invalid timestamp');
          const changes = decide({ wallet: row ? rehydrateWallet(row) : null,
            reference: reference ? rehydrateWager(reference) : null, reversalAlreadyProcessed, now });

          const transaction = newWagerRecord(changes.transaction);
          transaction.result = { ...changes.result };
          if (changes.referenceRetry) {
            transaction.referenceAttempts = changes.referenceRetry.attempts;
            transaction.nextAttemptAt = changes.referenceRetry.nextAttemptAt;
            transaction.referenceExpiresAt = changes.referenceRetry.expiresAt;
          }
          em.persist(em.create(WagerEntity, transaction));
          await em.flush();
          if (changes.ledger) {
            if (!row) throw new Error('Financial movement requires a locked wallet');
            Object.assign(row, walletRecord(changes.wallet));
            em.persist(em.create(LedgerEntity, ledgerRecord(changes.ledger)));
          }
          for (const event of changes.events) em.persist(em.create(OutboxEntity, newOutboxRecord(event)));
          await em.flush();
          // transactional() commits and evaluates deferred constraints before run() resolves.
          return this.finishInbox(em, submissionResponse(changes.result, false), delivery);
        }, { isolationLevel: IsolationLevel.READ_COMMITTED });
      } catch (error) {
        if (error instanceof ApplicationError || error instanceof DomainError) throw error;
        if (isRetryableTransactionError(error) && attempt < MAX_TRANSACTION_ATTEMPTS) {
          await Bun.sleep(25 + Math.floor(Math.random() * 76));
          continue;
        }
        const constraint = error && typeof error === 'object' && 'constraint' in error ? error.constraint : undefined;
        if (databaseErrorCode(error) === '23505' && typeof constraint === 'string' && IDENTITY_CONSTRAINTS.has(constraint)) {
          return this.resolveCollision(request, delivery);
        }
        throwStorageError(error, 'wager', { walletId: request.payload.walletId, providerId: request.payload.providerId });
      }
    }
    throw new Error('Transaction retry loop exhausted without an outcome');
  }

  private async resolveExisting(em: EntityManager, request: PreparedWagerRequest) {
    // One statement gives both identities the same snapshot; key conflicts take precedence.
    const rows = await em.find(WagerEntity, { $or: [
      { idempotencyKey: request.idempotencyKey },
      { providerId: request.payload.providerId, externalTransactionId: request.payload.externalTransactionId },
    ] }, { refresh: true });
    const keyed = rows.find((row) => row.idempotencyKey === request.idempotencyKey);
    if (keyed) {
      if (keyed.payloadHash !== request.payloadHash) throw new DomainError('IDEMPOTENCY_CONFLICT', 'Idempotency key is already used with another payload');
      return submissionResponse(this.savedResult(keyed), true);
    }
    if (rows.length) throw new ApplicationError('EXTERNAL_TRANSACTION_CONFLICT', 'Provider transaction already exists under another key');
    return null;
  }

  private async resolveCollision(request: PreparedWagerRequest, delivery?: InboxDelivery) {
    try {
      // The losing SQL transaction is already rolled back. Never query its aborted context.
      return await this.orm.em.fork().transactional(async (em) => {
        await em.execute("SET LOCAL statement_timeout = '10s'");
        await em.execute("SET LOCAL lock_timeout = '2s'");
        await this.claimInbox(em, delivery);
        const result = await this.resolveExisting(em, request);
        if (!result) throw new ApplicationError('STORAGE_UNAVAILABLE', 'Transaction identity could not be resolved; retry the same request');
        return this.finishInbox(em, result, delivery);
      }, { isolationLevel: IsolationLevel.READ_COMMITTED });
    } catch (error) {
      if (error instanceof ApplicationError || error instanceof DomainError) throw error;
      throwStorageError(error, 'wager', { walletId: request.payload.walletId, providerId: request.payload.providerId });
    }
  }

  private async claimInbox(em: EntityManager, delivery: InboxDelivery | undefined): Promise<boolean> {
    if (!delivery) return false;
    await em.execute(`INSERT INTO wagering.inbox_messages(consumer_name,message_id,payload_hash,received_at)
      VALUES (?,?,?,clock_timestamp()) ON CONFLICT (consumer_name,message_id) DO NOTHING`,
    [delivery.consumerName, delivery.messageId, delivery.payloadHash]);
    const inbox = await em.findOneOrFail(InboxEntity, { consumerName: delivery.consumerName, messageId: delivery.messageId },
      { lockMode: LockMode.PESSIMISTIC_WRITE });
    if (inbox.payloadHash !== delivery.payloadHash) throw new ApplicationError('INBOX_CONFLICT', 'Message identity was reused with another payload');
    return inbox.processedAt !== null;
  }
  private async finishInbox(em: EntityManager, response: SubmissionResponse, delivery: InboxDelivery | undefined) {
    if (delivery) await em.execute(`UPDATE wagering.inbox_messages SET processed_at=clock_timestamp()
      WHERE consumer_name=? AND message_id=? AND processed_at IS NULL`, [delivery.consumerName, delivery.messageId]);
    return response;
  }

  private savedResult(row: WagerRecord): ProcessingResult {
    const result = row.result;
    const balance = result?.balance;
    const validBalance = balance !== null && typeof balance === 'object' &&
      'amount' in balance && typeof balance.amount === 'string' && /^(0|[1-9]\d*)\.\d{2}$/.test(balance.amount) &&
      'currency' in balance && balance.currency === row.currency;
    if (!result || result.transactionId !== row.id || result.status !== row.status || !validBalance ||
      (row.status === 'REJECTED' || row.status === 'FAILED' ? result.failureCode !== row.failureCode || !row.failureCode : result.failureCode !== undefined) ||
      (row.status === 'FAILED' && row.failureCode !== 'PERMANENT_INFRASTRUCTURE_FAILURE') ||
      (row.status === 'REJECTED' && !WAGER_REJECTION_CODES.some((code) => code === row.failureCode))) {
      throw new ApplicationError('STORAGE_FAILURE', 'Saved transaction outcome is missing or inconsistent');
    }
    try { Money.from(balance as { amount: string; currency: string }); }
    catch { throw new ApplicationError('STORAGE_FAILURE', 'Saved transaction balance is invalid'); }
    // Return only contract fields, even if transport metadata was accidentally stored previously.
    return { transactionId: row.id, status: row.status, balance,
      ...(row.failureCode ? { failureCode: row.failureCode } : {}) } as ProcessingResult;
  }
}
