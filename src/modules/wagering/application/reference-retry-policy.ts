export const REFERENCE_RETRY_POLICY = Object.freeze({
  ttlMs: 24 * 60 * 60 * 1000,
  initialDelayMs: 1000,
  maximumDelayMs: 5 * 60 * 1000,
});

export type ReferenceRetryDecision =
  | { action: 'REJECT'; failureCode: 'REFERENCE_EXPIRED' }
  | { action: 'WAIT'; nextAttemptAt: Date; expiresAt: Date };

/** completedAttempts counts durable worker reference checks, excluding infrastructure failures. */
export function planReferenceRetry(acceptedAt: Date, completedAttempts: number, now: Date): ReferenceRetryDecision {
  if (!Number.isFinite(acceptedAt.getTime()) || !Number.isFinite(now.getTime()) ||
    !Number.isSafeInteger(completedAttempts) || completedAttempts < 0 || now < acceptedAt) {
    throw new RangeError('Invalid reference scheduling state');
  }
  const expiresAt = new Date(acceptedAt.getTime() + REFERENCE_RETRY_POLICY.ttlMs);
  if (now >= expiresAt) return { action: 'REJECT', failureCode: 'REFERENCE_EXPIRED' };
  const delay = Math.min(REFERENCE_RETRY_POLICY.maximumDelayMs,
    REFERENCE_RETRY_POLICY.initialDelayMs * 2 ** Math.min(completedAttempts, 9));
  return { action: 'WAIT', expiresAt, nextAttemptAt: new Date(Math.min(now.getTime() + delay, expiresAt.getTime())) };
}
