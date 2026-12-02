import { IsolationLevel, LockMode } from '@mikro-orm/core';
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql';
import { ApplicationError } from '../../../shared/application/application-error';
import { DomainError } from '../../../shared/domain/domain-error';
import { databaseErrorCode, isRetryableTransactionError, throwStorageError } from '../../../shared/infrastructure/persistence/database-errors';
import { WalletEntity, WagerEntity, LedgerEntity, OutboxEntity, InboxEntity } from '../../../shared/infrastructure/persistence/entities';
import { walletRecord, rehydrateWallet, rehydrateWager, newWagerRecord, ledgerRecord, newOutboxRecord } from '../../../shared/infrastructure/persistence/mappers';
import type { PreparedWagerRequest } from '../application/wager-request';
import { submissionResponse, type SubmissionResponse } from '../application/processing-result';
import { savedProcessingResult } from './saved-processing-result';
import { logger, logContext, safeErrorCode, withLogContext } from '../../../shared/infrastructure/observability/logger';
import { metrics } from '../../../shared/infrastructure/observability/metrics';
import type { InboxDelivery, WagerProcessingStore, WagerProcessingChanges, WagerProcessingState, WagerStoreContext, AuthorizeExistingWager } from '../application/wager-processing-store';

const MAX_TRANSACTION_ATTEMPTS = 3;
const IDENTITY_CONSTRAINTS = new Set([
  'wager_transactions_idempotency_key_key', 'wager_transactions_provider_id_external_transaction_id_key',
]);

/** Shared PostgreSQL adapter; HTTP and SQS transport modules are added separately. */
export class PostgresWagerProcessingStore implements WagerProcessingStore {
  constructor(private readonly orm: MikroORM) {}

  async run(request: PreparedWagerRequest, decide: (state: WagerProcessingState) => WagerProcessingChanges, delivery?: InboxDelivery,
    context?: WagerStoreContext) {
    return withLogContext({ correlationId: context?.correlationId ?? logContext().correlationId,
      causationId: context?.causationId, messageId: delivery?.messageId,
      walletId: request.payload.walletId, providerId: request.payload.providerId,
      ...(delivery ? { service: 'worker' as const, source: 'sqs' } : {}) }, () => this.runRequest(request, decide, delivery, context?.authorizeExisting));
  }

  private async runRequest(request: PreparedWagerRequest, decide: (state: WagerProcessingState) => WagerProcessingChanges, delivery?: InboxDelivery, authorize?: AuthorizeExistingWager) {
    for (let attempt = 1; attempt <= MAX_TRANSACTION_ATTEMPTS; attempt++) {
      if (attempt > 1) metrics.retry('sql');
      let duplicateLayer: 'inbox' | 'transaction' = 'transaction';
      try {
        // A fresh identity map on every attempt prevents using state from a rolled-back transaction.
        const result = await this.orm.em.fork().transactional(async (em) => {
          await em.execute("SET LOCAL lock_timeout = '2s'");
          await em.execute("SET LOCAL statement_timeout = '10s'");
          await em.execute("SET LOCAL application_name = 'wager-processor'");
          const processedInbox = await this.claimInbox(em, delivery);
          if (processedInbox) duplicateLayer = 'inbox';
          const replay = await this.resolveExisting(em, request, authorize);
          if (replay) return this.finishInbox(em, replay, delivery);
          if (processedInbox) throw new ApplicationError('STORAGE_FAILURE', 'Processed inbox has no matching transaction');
          const row = await em.findOne(WalletEntity, { id: request.payload.walletId }, { lockMode: LockMode.PESSIMISTIC_WRITE });
          // A same-wallet winner may have committed while this request waited for the lock.
          const winner = await this.resolveExisting(em, request, authorize);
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
        this.logResult(request, result);
        this.observeResult(request, result, duplicateLayer);
        return result;
      } catch (error) {
        metrics.lockConflict('wager', databaseErrorCode(error));
        if (error instanceof ApplicationError || error instanceof DomainError) throw error;
        if (isRetryableTransactionError(error) && attempt < MAX_TRANSACTION_ATTEMPTS) {
          logger.log('warn', 'retry_scheduled', { stage: 'sql', attempt: attempt + 1, code: safeErrorCode(error),
            walletId: request.payload.walletId, providerId: request.payload.providerId });
          await Bun.sleep(25 + Math.floor(Math.random() * 76));
          continue;
        }
        const constraint = error && typeof error === 'object' && 'constraint' in error ? error.constraint : undefined;
        if (databaseErrorCode(error) === '23505' && typeof constraint === 'string' && IDENTITY_CONSTRAINTS.has(constraint)) {
          const result = await this.resolveCollision(request, delivery, authorize);
          this.logResult(request, result.response); this.observeResult(request, result.response, result.layer); return result.response;
        }
        throwStorageError(error, 'wager', { walletId: request.payload.walletId, providerId: request.payload.providerId });
      }
    }
    throw new Error('Transaction retry loop exhausted without an outcome');
  }

  private observeResult(request: PreparedWagerRequest, result: SubmissionResponse, layer: 'inbox' | 'transaction') {
    const source = logContext().source ?? 'http';
    if (result.idempotentReplay) metrics.replay(source, layer);
    else metrics.committed(source, request.payload.kind, result.status);
  }

  private logResult(request: PreparedWagerRequest, result: SubmissionResponse) {
    logger.log('info', result.idempotentReplay ? 'wager_replayed' : 'wager_committed', {
      transactionId: result.transactionId, walletId: request.payload.walletId, providerId: request.payload.providerId,
      kind: request.payload.kind, status: result.status, idempotentReplay: result.idempotentReplay,
      source: logContext().source ?? 'http' });
  }

  private async resolveExisting(em: EntityManager, request: PreparedWagerRequest, authorize?: AuthorizeExistingWager) {
    // One statement gives both identities the same snapshot; key conflicts take precedence.
    const rows = await em.find(WagerEntity, { $or: [
      { idempotencyKey: request.idempotencyKey },
      { providerId: request.payload.providerId, externalTransactionId: request.payload.externalTransactionId },
    ] }, { refresh: true });
    const keyed = rows.find((row) => row.idempotencyKey === request.idempotencyKey);
    if (keyed) {
      await authorize?.({ providerId: keyed.providerId, walletId: keyed.walletId });
      if (keyed.payloadHash !== request.payloadHash) throw new DomainError('IDEMPOTENCY_CONFLICT', 'Idempotency key is already used with another payload');
      return submissionResponse(savedProcessingResult(keyed), true);
    }
    if (rows.length) {
      await authorize?.({ providerId: rows[0]!.providerId, walletId: rows[0]!.walletId });
      throw new ApplicationError('EXTERNAL_TRANSACTION_CONFLICT', 'Provider transaction already exists under another key');
    }
    return null;
  }

  private async resolveCollision(request: PreparedWagerRequest, delivery?: InboxDelivery, authorize?: AuthorizeExistingWager) {
    try {
      // The losing SQL transaction is already rolled back. Never query its aborted context.
      return await this.orm.em.fork().transactional(async (em) => {
        await em.execute("SET LOCAL statement_timeout = '10s'");
        await em.execute("SET LOCAL lock_timeout = '2s'");
        const processed = await this.claimInbox(em, delivery);
        const result = await this.resolveExisting(em, request, authorize);
        if (!result) throw new ApplicationError('STORAGE_UNAVAILABLE', 'Transaction identity could not be resolved; retry the same request');
        return { response: await this.finishInbox(em, result, delivery), layer: processed ? 'inbox' as const : 'transaction' as const };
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

}
