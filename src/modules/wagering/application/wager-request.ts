import { createHash } from 'node:crypto';
import { ApplicationError } from '../../../shared/application/application-error';
import { DomainError } from '../../../shared/domain/domain-error';
import { Money, type MoneyProps } from '../../../shared/domain/money';
import type { WagerKind } from '../domain/wager-transaction';

export type ExternalWagerKind = Exclude<WagerKind, 'OPENING'>;
export interface WagerPayload {
  readonly providerId: string;
  readonly externalTransactionId: string;
  readonly playerId: string;
  readonly walletId: string;
  readonly roundId: string;
  readonly gameId: string;
  readonly kind: ExternalWagerKind;
  readonly money: Readonly<MoneyProps>;
  readonly referenceExternalTransactionId?: string;
}
export interface PreparedWagerRequest {
  readonly idempotencyKey: string;
  readonly payload: WagerPayload;
  readonly payloadHash: string;
}
export const PAYLOAD_HASH_VERSION = 1;

const FIELDS = ['providerId', 'externalTransactionId', 'playerId', 'walletId', 'roundId', 'gameId',
  'kind', 'money', 'referenceExternalTransactionId'];
const KINDS = ['BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK'];

function invalid(message: string): never { throw new ApplicationError('INVALID_INPUT', message); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('Expected a JSON object');
  return value as Record<string, unknown>;
}
function identifier(value: unknown, field: string, provider = false): string {
  const pattern = provider ? /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/ : /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$/;
  if (typeof value !== 'string' || !pattern.test(value)) return invalid(`Invalid ${field}`);
  return value;
}
function uuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    return invalid(`${field} must be a UUID`);
  }
  return value.toLowerCase();
}

/** Transport adapters supply only business fields and a separate mandatory key. */
export function prepareWagerRequest(input: unknown, key: unknown): PreparedWagerRequest {
  if (typeof key !== 'string' || !/^[!-~]{1,200}$/.test(key) || key.startsWith('internal:')) {
    return invalid('A nonempty Idempotency-Key of at most 200 visible ASCII characters is required; internal: is reserved');
  }
  const body = object(input);
  if (Object.keys(body).some((field) => !FIELDS.includes(field))) return invalid('Unexpected wagering field');
  const providerId = identifier(body.providerId, 'providerId', true);
  const externalTransactionId = identifier(body.externalTransactionId, 'externalTransactionId');
  const playerId = uuid(body.playerId, 'playerId');
  const walletId = uuid(body.walletId, 'walletId');
  const roundId = identifier(body.roundId, 'roundId');
  const gameId = identifier(body.gameId, 'gameId');
  if (typeof body.kind !== 'string' || !KINDS.includes(body.kind)) return invalid('Unsupported transaction kind');
  const kind = body.kind as ExternalWagerKind;
  const amount = object(body.money);
  if (Object.keys(amount).some((field) => !['amount', 'currency'].includes(field)) ||
    typeof amount.amount !== 'string' || typeof amount.currency !== 'string') return invalid('Expected decimal-string money');
  if (amount.currency !== 'BRL') throw new DomainError('CURRENCY_MISMATCH', 'Only BRL is accepted');
  const money = Money.from({ amount: amount.amount, currency: amount.currency });
  if (kind === 'LOSS' ? !money.isZero() : !money.isPositive()) {
    throw new DomainError('INVALID_MONEY', 'LOSS requires zero; financial operations require a positive amount');
  }
  let reference: string | undefined;
  if (Object.hasOwn(body, 'referenceExternalTransactionId')) {
    reference = identifier(body.referenceExternalTransactionId, 'referenceExternalTransactionId');
  }
  if (kind === 'BET' && reference !== undefined) return invalid('BET cannot reference a transaction');
  if ((kind === 'REFUND' || kind === 'ROLLBACK') && reference === undefined) return invalid('A reversal requires a reference');
  if (reference === externalTransactionId) return invalid('A transaction cannot reference itself');
  const payload: WagerPayload = Object.freeze({ providerId, externalTransactionId, playerId, walletId,
    roundId, gameId, kind, money: Object.freeze(money.toJSON()),
    ...(reference === undefined ? {} : { referenceExternalTransactionId: reference }) });
  return Object.freeze({ idempotencyKey: key, payload,
    payloadHash: createHash('sha256').update(canonicalWagerPayload(payload), 'utf8').digest('hex') });
}

/** v1: recursively sorted JSON keys; all leaves in the validated payload are strings. */
export function canonicalWagerPayload(payload: WagerPayload): string {
  return canonicalStringObject(payload);
}

/** Canonical JSON for validated objects whose leaves are strings (business/inbox contracts). */
export function canonicalStringObject(value: object): string {
  function serialize(value: unknown): string {
    if (typeof value === 'string') return JSON.stringify(value);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const fields = value as Record<string, unknown>;
      return `{${Object.keys(fields).sort().map((key) => `${JSON.stringify(key)}:${serialize(fields[key])}`).join(',')}}`;
    }
    throw new TypeError('Canonical business payload contains an unsupported value');
  }
  return serialize(value);
}
