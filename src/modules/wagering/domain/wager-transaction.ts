import { DomainError, type FailureCode } from '../../../shared/domain/domain-error';
import { Money } from '../../../shared/domain/money';
import type { LedgerDirection } from '../../wallets/domain/wallet-ledger-entry';

export type WagerKind = 'OPENING' | 'BET' | 'WIN' | 'LOSS' | 'REFUND' | 'ROLLBACK';
export type WagerStatus = 'PENDING' | 'PENDING_REFERENCE' | 'PROCESSED' | 'REJECTED' | 'FAILED';
export interface WagerProps {
  id: string; providerId: string; externalTransactionId: string; idempotencyKey: string;
  payloadHash: string; walletId: string; playerId: string; roundId: string; gameId: string;
  kind: WagerKind; money: Money; referenceExternalTransactionId?: string; createdAt: Date;
}
export interface WagerState extends WagerProps {
  status: WagerStatus; referenceTransactionId?: string; failureCode?: FailureCode; processedAt?: Date;
}

export class WagerTransaction {
  private constructor(private state: WagerState) {}
  static create(props: WagerProps): WagerTransaction {
    if (props.kind === 'OPENING') throw new DomainError('INVALID_TRANSACTION', 'OPENING is internal');
    if (!['BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK'].includes(props.kind)) {
      throw new DomainError('INVALID_TRANSACTION', 'Unknown transaction kind');
    }
    if (props.money.isNegative() || (props.kind === 'LOSS' ? !props.money.isZero() : !props.money.isPositive())) {
      throw new DomainError('INVALID_MONEY', 'LOSS must be zero; financial operations must be positive');
    }
    if (['REFUND', 'ROLLBACK'].includes(props.kind) && !props.referenceExternalTransactionId) {
      throw new DomainError('INVALID_TRANSACTION', 'A reversal requires a reference');
    }
    if (props.kind === 'BET' && props.referenceExternalTransactionId) {
      throw new DomainError('INVALID_TRANSACTION', 'BET cannot reference another transaction');
    }
    return WagerTransaction.rehydrate({ ...props, status: 'PENDING' });
  }
  static opening(props: Omit<WagerProps, 'kind' | 'referenceExternalTransactionId'>): WagerTransaction {
    if (!props.money.isPositive()) throw new DomainError('INVALID_MONEY', 'Opening transaction must be positive');
    return WagerTransaction.rehydrate({ ...props, kind: 'OPENING', status: 'PENDING' });
  }
  static rehydrate(state: WagerState): WagerTransaction {
    return new WagerTransaction({ ...state, createdAt: new Date(state.createdAt),
      ...(state.processedAt ? { processedAt: new Date(state.processedAt) } : {}) });
  }
  get id() { return this.state.id; }
  get providerId() { return this.state.providerId; }
  get externalTransactionId() { return this.state.externalTransactionId; }
  get idempotencyKey() { return this.state.idempotencyKey; }
  get payloadHash() { return this.state.payloadHash; }
  get walletId() { return this.state.walletId; }
  get playerId() { return this.state.playerId; }
  get roundId() { return this.state.roundId; }
  get gameId() { return this.state.gameId; }
  get kind() { return this.state.kind; }
  get money() { return this.state.money; }
  get status() { return this.state.status; }
  get referenceExternalTransactionId() { return this.state.referenceExternalTransactionId; }
  get referenceTransactionId() { return this.state.referenceTransactionId; }
  get failureCode() { return this.state.failureCode; }
  get createdAt() { return new Date(this.state.createdAt); }
  get processedAt() { return this.state.processedAt ? new Date(this.state.processedAt) : undefined; }
  isTerminal() { return ['PROCESSED', 'REJECTED', 'FAILED'].includes(this.status); }
  affectsBalance() { return this.kind !== 'LOSS'; }
  requiresReference() { return this.kind === 'REFUND' || this.kind === 'ROLLBACK' || !!this.referenceExternalTransactionId; }
  matchesPayload(hash: string) { return this.payloadHash === hash; }
  validateReference(reference: WagerTransaction): void {
    if (reference.externalTransactionId !== this.referenceExternalTransactionId || reference.id === this.id ||
      reference.providerId !== this.providerId || reference.walletId !== this.walletId ||
      reference.playerId !== this.playerId || reference.roundId !== this.roundId || reference.money.currency !== this.money.currency) {
      throw new DomainError('REFERENCE_MISMATCH', 'Reference must match provider, wallet, player, currency, and round');
    }
    const validKind = this.kind === 'ROLLBACK' ? ['BET', 'WIN', 'REFUND'].includes(reference.kind) : reference.kind === 'BET';
    if (!validKind || (['REFUND', 'ROLLBACK'].includes(this.kind) && !reference.money.equals(this.money))) {
      throw new DomainError('REFERENCE_MISMATCH', 'Reference kind or reversal amount does not match');
    }
    if (reference.status !== 'PROCESSED') throw new DomainError('REFERENCE_NOT_PROCESSED', 'Reference must be processed');
  }
  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection {
    if (!this.affectsBalance()) throw new DomainError('INVALID_TRANSACTION', 'LOSS has no ledger direction');
    if (this.requiresReference()) {
      if (!reference) throw new DomainError('REFERENCE_NOT_PROCESSED', 'Reference is required');
      this.validateReference(reference);
    }
    if (this.kind === 'ROLLBACK') return reference!.kind === 'BET' ? 'CREDIT' : 'DEBIT';
    return this.kind === 'BET' ? 'DEBIT' : 'CREDIT';
  }
  markProcessed(reference: WagerTransaction | undefined, at: Date): void {
    this.assertMutable();
    if (this.requiresReference()) {
      if (!reference) throw new DomainError('REFERENCE_NOT_PROCESSED', 'Reference is required');
      this.validateReference(reference);
    }
    this.state = { ...this.state, status: 'PROCESSED', processedAt: new Date(at),
      ...(reference ? { referenceTransactionId: reference.id } : {}) };
  }
  markPendingReference(): void {
    this.assertMutable();
    if (!this.requiresReference()) throw new DomainError('INVALID_TRANSACTION_STATE', 'Transaction does not use a reference');
    this.state = { ...this.state, status: 'PENDING_REFERENCE' };
  }
  reject(code: FailureCode): void { this.assertMutable(); this.state = { ...this.state, status: 'REJECTED', failureCode: code }; }
  fail(code: FailureCode): void { this.assertMutable(); this.state = { ...this.state, status: 'FAILED', failureCode: code }; }
  private assertMutable(): void {
    if (this.isTerminal()) throw new DomainError('INVALID_TRANSACTION_STATE', 'Terminal transactions cannot transition');
  }
}
