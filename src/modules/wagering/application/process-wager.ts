import { ApplicationError } from '../../../shared/application/application-error';
import { DomainError } from '../../../shared/domain/domain-error';
import { Money } from '../../../shared/domain/money';
import { OutboxMessage } from '../../../shared/domain/outbox-message';
import { Wallet } from '../../wallets/domain/wallet';
import type { WalletLedgerEntry } from '../../wallets/domain/wallet-ledger-entry';
import { WagerTransaction } from '../domain/wager-transaction';
import { WalletBalanceChanged, WagerTransactionPendingReference, WagerTransactionProcessed, WagerTransactionRejected } from '../domain/events';
import { prepareWagerRequest, type PreparedWagerRequest } from './wager-request';
import type { WagerRejectionCode, ProcessingResult } from './processing-result';
import { planReferenceRetry } from './reference-retry-policy';
import type { InboxDelivery, WagerProcessingChanges, WagerProcessingState, WagerProcessingStore, AuthorizeExistingWager } from './wager-processing-store';
import type { WagerExecutionObserver } from './wager-execution-observer';

export interface WagerExecutionContext { readonly correlationId: string; readonly causationId?: string; readonly delivery?: InboxDelivery; readonly authorizeExisting?: AuthorizeExistingWager }

export class ProcessWager {
  constructor(private readonly store: WagerProcessingStore, private readonly newId: () => string = () => crypto.randomUUID(),
    private readonly observer?: WagerExecutionObserver) {}

  execute(input: unknown, idempotencyKey: unknown, context: WagerExecutionContext) {
    const started = performance.now();
    const observe = (outcome: string) => {
      try { this.observer?.processing(context.delivery ? 'sqs' : 'http', outcome, (performance.now() - started) / 1000); }
      catch { /* Telemetry cannot change financial outcomes. */ }
    };
    try {
      const request = prepareWagerRequest(input, idempotencyKey);
      return this.store.run(request, (state) => this.decide(request, state, context), context.delivery, context).then(result => {
        observe(result.idempotentReplay ? 'replayed' : result.status.toLowerCase()); return result;
      }, error => { observe('error'); throw error; });
    } catch (error) { observe('error'); throw error; }
  }

  private decide(request: PreparedWagerRequest, state: WagerProcessingState,
    context: WagerExecutionContext): WagerProcessingChanges {
    const transaction = WagerTransaction.create({ ...request.payload, id: this.newId(), idempotencyKey: request.idempotencyKey,
      payloadHash: request.payloadHash, money: Money.from(request.payload.money), createdAt: state.now });
    return this.apply(transaction, state, context);
  }

  resume(transaction: WagerTransaction, state: WagerProcessingState, context: WagerExecutionContext,
    retry: { attempts: number; expiresAt: Date; savedResult: ProcessingResult }): WagerProcessingChanges {
    if (transaction.status !== 'PENDING_REFERENCE' || retry.savedResult.status !== 'PENDING_REFERENCE' ||
      retry.savedResult.transactionId !== transaction.id) throw new DomainError('INVALID_TRANSACTION_STATE', 'Only pending reference transactions can resume');
    return this.apply(transaction, state, context, retry);
  }

  private apply(transaction: WagerTransaction, state: WagerProcessingState, context: WagerExecutionContext,
    continuation?: { attempts: number; expiresAt: Date; savedResult: ProcessingResult }): WagerProcessingChanges {
    const loaded = state.wallet;
    if (!loaded) throw new ApplicationError('WALLET_NOT_FOUND', 'Wallet not found');
    if (loaded.id !== transaction.walletId || loaded.playerId !== transaction.playerId) {
      throw new ApplicationError('INVALID_INPUT', 'Wallet does not belong to this player');
    }
    if (loaded.currency !== transaction.money.currency) throw new DomainError('CURRENCY_MISMATCH', 'Wallet currency must match');
    // Work on a detached aggregate; exceptions cannot leak partial in-memory mutations to the adapter.
    const wallet = Wallet.rehydrate({ id: loaded.id, playerId: loaded.playerId, currency: loaded.currency,
      balance: loaded.balance, version: loaded.version, createdAt: loaded.createdAt, updatedAt: loaded.updatedAt });
    const reference = transaction.requiresReference() ? state.reference : null;
    const eventContext = { aggregateId: wallet.id, correlationId: context.correlationId,
      ...(context.causationId === undefined ? {} : { causationId: context.causationId }), occurredAt: state.now };
    const eventData = { transactionId: transaction.id, walletId: wallet.id, providerId: transaction.providerId };

    const reject = (failureCode: WagerRejectionCode): WagerProcessingChanges => {
      transaction.reject(failureCode);
      const result: ProcessingResult = { transactionId: transaction.id, status: 'REJECTED',
        balance: wallet.balance.toJSON(), failureCode };
      return { wallet, transaction, result, events: [OutboxMessage.enqueue(WagerTransactionRejected.create({
        ...eventContext, eventId: this.newId(), data: { ...eventData, failureCode } }))] };
    };
    const waitForReference = (): WagerProcessingChanges => {
      const retry = planReferenceRetry(transaction.createdAt, continuation?.attempts ?? 0, state.now);
      if (retry.action === 'REJECT') return reject(retry.failureCode);
      const firstWait = transaction.status !== 'PENDING_REFERENCE';
      transaction.markPendingReference();
      const expiresAt = continuation?.expiresAt ?? retry.expiresAt;
      return { wallet, transaction, result: continuation?.savedResult ?? { transactionId: transaction.id, status: 'PENDING_REFERENCE', balance: wallet.balance.toJSON() },
        referenceRetry: { attempts: continuation?.attempts ?? 0,
          nextAttemptAt: new Date(Math.min(retry.nextAttemptAt.getTime(), expiresAt.getTime())), expiresAt },
        events: firstWait ? [OutboxMessage.enqueue(WagerTransactionPendingReference.create({ ...eventContext,
          eventId: this.newId(), data: { ...eventData, referenceExternalTransactionId: transaction.referenceExternalTransactionId! } }))] : [] };
    };

    if (continuation && state.now >= continuation.expiresAt) return reject('REFERENCE_EXPIRED');

    if (transaction.requiresReference()) {
      if (!reference) return waitForReference();
      try { transaction.validateReference(reference); }
      catch (error) {
        if (!(error instanceof DomainError)) throw error;
        if (error.code === 'REFERENCE_MISMATCH') return reject('REFERENCE_MISMATCH');
        if (error.code === 'REFERENCE_NOT_PROCESSED') {
          return reference.isTerminal() ? reject('REFERENCE_NOT_PROCESSED') : waitForReference();
        }
        throw error;
      }
      if ((transaction.kind === 'REFUND' || transaction.kind === 'ROLLBACK') && state.reversalAlreadyProcessed) {
        return reject('ALREADY_REVERSED');
      }
    }

    let ledger: WalletLedgerEntry | undefined;
    if (transaction.affectsBalance()) {
      const direction = transaction.ledgerDirectionFor(reference ?? undefined);
      const movement = { entryId: this.newId(), transactionId: transaction.id, money: transaction.money, at: state.now };
      try { ledger = direction === 'CREDIT' ? wallet.credit(movement) : wallet.debit(movement, transaction.kind === 'ROLLBACK'); }
      catch (error) {
        if (!(error instanceof DomainError)) throw error;
        if (error.code === 'INSUFFICIENT_FUNDS' || error.code === 'REVERSAL_INSUFFICIENT_FUNDS') return reject(error.code);
        if (direction === 'CREDIT' && error.code === 'INVALID_MONEY') return reject('BALANCE_LIMIT_EXCEEDED');
        throw error;
      }
    }
    transaction.markProcessed(reference ?? undefined, state.now);
    const result: ProcessingResult = { transactionId: transaction.id, status: 'PROCESSED', balance: wallet.balance.toJSON() };
    const events = [OutboxMessage.enqueue(WagerTransactionProcessed.create({ ...eventContext, eventId: this.newId(),
      data: { ...eventData, balance: result.balance } }))];
    if (ledger) events.push(OutboxMessage.enqueue(WalletBalanceChanged.create({ ...eventContext, eventId: this.newId(),
      data: { walletId: wallet.id, transactionId: transaction.id, direction: ledger.direction, money: ledger.money.toJSON(),
        balanceBefore: ledger.balanceBefore.toJSON(), balanceAfter: ledger.balanceAfter.toJSON(), walletVersion: wallet.version } })));
    return { wallet, transaction, result, events, ...(ledger ? { ledger } : {}) };
  }
}
