import { createHash } from 'node:crypto';
import { ApplicationError } from '../../../shared/application/application-error';
import { canonicalStringObject, prepareWagerRequest } from '../application/wager-request';
import type { InboxDelivery } from '../application/wager-processing-store';

export const WAGER_CONSUMER_NAME = 'wager-transactions-v1';
export function parseSqsWagerMessage(body: string | undefined) {
  const invalid = (): never => { throw new ApplicationError('INVALID_INPUT', 'Invalid WagerTransactionRequested envelope'); };
  let value: unknown;
  try { value = JSON.parse(body ?? ''); } catch { return invalid(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const envelope = value as Record<string, unknown>;
  if (Object.keys(envelope).some((key) => !['messageId', 'type', 'occurredAt', 'data', 'correlationId'].includes(key)) ||
    envelope.type !== 'WagerTransactionRequested' || typeof envelope.messageId !== 'string' || !/^[!-~]{1,128}$/.test(envelope.messageId) ||
    typeof envelope.occurredAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(envelope.occurredAt) ||
    !Number.isFinite(Date.parse(envelope.occurredAt)) || new Date(envelope.occurredAt).toISOString() !== envelope.occurredAt ||
    (envelope.correlationId !== undefined && (typeof envelope.correlationId !== 'string' || !/^[!-~]{1,128}$/.test(envelope.correlationId))) ||
    !envelope.data || typeof envelope.data !== 'object' || Array.isArray(envelope.data)) return invalid();
  const { idempotencyKey, ...business } = envelope.data as Record<string, unknown>;
  const request = prepareWagerRequest(business, idempotencyKey);
  const delivery: InboxDelivery = { consumerName: WAGER_CONSUMER_NAME, messageId: envelope.messageId,
    payloadHash: createHash('sha256').update(canonicalStringObject({ type: envelope.type,
      data: { ...request.payload, idempotencyKey: request.idempotencyKey } }), 'utf8').digest('hex') };
  return { request, delivery, correlationId: envelope.correlationId ?? envelope.messageId };
}
