import { IsolationLevel, LockMode } from '@mikro-orm/core';
import { MikroORM } from '@mikro-orm/postgresql';
import { WalletEntity, WagerEntity, LedgerEntity, OutboxEntity } from '../../../shared/infrastructure/persistence/entities';
import { rehydrateWallet, rehydrateWager, walletRecord, ledgerRecord, newOutboxRecord } from '../../../shared/infrastructure/persistence/mappers';
import { isRetryableTransactionError, throwStorageError } from '../../../shared/infrastructure/persistence/database-errors';
import { REFERENCE_RETRY_POLICY } from '../application/reference-retry-policy';
import type { ProcessWager } from '../application/process-wager';
import { savedProcessingResult } from './saved-processing-result';
import { logger, safeErrorCode, withLogContext } from '../../../shared/infrastructure/observability/logger';
import { metrics } from '../../../shared/infrastructure/observability/metrics';
import { databaseErrorCode } from '../../../shared/infrastructure/persistence/database-errors';

export class ReferenceRetryWorker {
  constructor(private readonly orm: MikroORM, private readonly processor: ProcessWager) {}
  async pollOnce(): Promise<boolean> {
    return withLogContext({ service: 'worker', source: 'reference' }, () => this.poll());
  }
  private async poll(): Promise<boolean> {
    // One candidate per wallet prevents a busy wallet's backlog from hiding other wallets.
    const candidates = await this.orm.em.fork().execute<{ id: string; walletId: string }[]>(`
      SELECT id,wallet_id AS "walletId" FROM (
        SELECT DISTINCT ON (wallet_id) id,wallet_id,next_attempt_at,created_at FROM wagering.wager_transactions
        WHERE status='PENDING_REFERENCE' AND (next_attempt_at IS NULL OR next_attempt_at<=clock_timestamp())
        ORDER BY wallet_id,COALESCE(next_attempt_at,created_at),id
      ) due ORDER BY COALESCE(next_attempt_at,created_at),id LIMIT 25`);
    for (const candidate of candidates) if (await this.process(candidate.id, candidate.walletId)) return true;
    return false;
  }
  private async process(id: string, walletId: string): Promise<boolean> {
    const started = performance.now();
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (attempt > 1) metrics.retry('sql');
      let completed: Record<string, unknown> | undefined;
      let identifiers: Record<string, string> = { transactionId: id, walletId };
      try {
        const handled = await this.orm.em.fork().transactional(async (em) => {
          await em.execute("SET LOCAL lock_timeout='2s'"); await em.execute("SET LOCAL statement_timeout='10s'");
          await em.execute("SET LOCAL application_name='reference-worker'");
          // Match the normal processor's wallet-first order; never hold two wallet locks.
          const wallet = await em.findOne(WalletEntity, { id: walletId }, { lockMode: LockMode.PESSIMISTIC_PARTIAL_WRITE });
          if (!wallet) return false;
          const row = await em.findOne(WagerEntity, { id, status: 'PENDING_REFERENCE' }, { lockMode: LockMode.PESSIMISTIC_PARTIAL_WRITE, refresh: true });
          if (!row) return false;
          const [clock] = await em.execute<{ now: string }[]>('SELECT clock_timestamp() AS now');
          const now = new Date(clock!.now);
          if (row.nextAttemptAt && row.nextAttemptAt > now) return false;
          const reference = await em.findOne(WagerEntity, { providerId: row.providerId, externalTransactionId: row.referenceExternalTransactionId! });
          const reversalAlreadyProcessed = !!(reference && ['REFUND', 'ROLLBACK'].includes(row.kind) && await em.findOne(WagerEntity,
            { referenceTransactionId: reference.id, kind: row.kind, status: 'PROCESSED' }));
          const [context] = await em.execute<{ correlationId: string | null }[]>(`SELECT payload->>'correlationId' AS "correlationId"
            FROM wagering.outbox_messages WHERE aggregate_id=? AND event_type='WagerTransactionPendingReference'
              AND payload->'data'->>'transactionId'=? ORDER BY occurred_at,id LIMIT 1`, [walletId, row.id]);
          identifiers = { ...identifiers, correlationId: context?.correlationId ?? row.id, causationId: row.id, providerId: row.providerId };
          const expiresAt = row.referenceExpiresAt ?? new Date(row.createdAt.getTime() + REFERENCE_RETRY_POLICY.ttlMs);
          const changes = this.processor.resume(rehydrateWager(row), { wallet: rehydrateWallet(wallet),
            reference: reference ? rehydrateWager(reference) : null, reversalAlreadyProcessed, now },
          { correlationId: context?.correlationId ?? row.id, causationId: row.id },
          { attempts: row.referenceAttempts + 1, expiresAt, savedResult: savedProcessingResult(row) });
          row.status = changes.transaction.status; row.referenceTransactionId = changes.transaction.referenceTransactionId ?? null;
          row.failureCode = changes.transaction.failureCode ?? null; row.processedAt = changes.transaction.processedAt ?? null;
          row.result = { ...changes.result }; row.referenceAttempts++; row.referenceExpiresAt = expiresAt;
          row.nextAttemptAt = changes.referenceRetry?.nextAttemptAt ?? null;
          await em.flush();
          if (changes.ledger) {
            Object.assign(wallet, walletRecord(changes.wallet)); em.persist(em.create(LedgerEntity, ledgerRecord(changes.ledger)));
          }
          for (const event of changes.events) em.persist(em.create(OutboxEntity, newOutboxRecord(event)));
          await em.flush();
          completed = { ...identifiers, kind: row.kind, status: row.status, attempt: row.referenceAttempts,
            source: 'reference' };
          return true;
        }, { isolationLevel: IsolationLevel.READ_COMMITTED });
        if (handled && completed) {
          metrics.processing('reference', String(completed.status).toLowerCase(), (performance.now() - started) / 1000);
          logger.log('info', 'reference_checked', completed);
          if (completed.status === 'PENDING_REFERENCE') {
            metrics.retry('reference'); logger.log('info', 'retry_scheduled', { ...completed, stage: 'reference' });
          } else {
            metrics.committed('reference', String(completed.kind), String(completed.status));
            logger.log('info', 'wager_committed', completed);
          }
        }
        return handled;
      } catch (error) {
        metrics.lockConflict('reference', databaseErrorCode(error));
        if (isRetryableTransactionError(error) && attempt < 3) {
          logger.log('warn', 'retry_scheduled', { ...identifiers, stage: 'sql', attempt: attempt + 1, code: safeErrorCode(error) });
          await Bun.sleep(25 + Math.floor(Math.random() * 76)); continue;
        }
        metrics.processing('reference', 'error', (performance.now() - started) / 1000);
        throwStorageError(error, 'reference_worker', identifiers);
      }
    }
    return false;
  }
}
