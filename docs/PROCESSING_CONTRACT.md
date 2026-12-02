# Wager processing contract — version 1

This is the agreed final contract. HTTP submission/lookups, atomic processing/replay, and three-process acceptance are implemented and tested. The same use case powers SQS with atomic inbox, fleet operation, crash recovery, serialized receipts, and bounded shutdown. Reference/outbox workers are implemented; see RECOVERY_WORKERS.md. See HTTP_API.md and SQS_RECOVERY.md for transport details, and [OBSERVABILITY_CONTRACT.md](OBSERVABILITY_CONTRACT.md) for the implemented reconciliation/logging/metrics behavior. HTTP authentication and authorization are implemented; see [the authentication boundary](AUTHENTICATION_BOUNDARY.md).

## Input shared by HTTP and SQS

HTTP supplies the business JSON body and a separate mandatory `Idempotency-Key` header. SQS supplies the same business fields from `data`, with `data.idempotencyKey` extracted as the separate key. Both adapters must call `prepareWagerRequest`. The SQS envelope is validated separately; it is not passed as business input. Duplicate header values must be rejected, not joined or arbitrarily selected.

Required fields: providerId, externalTransactionId, playerId, walletId, roundId, gameId, kind, and money. Only referenceExternalTransactionId is optional. Unexpected fields are rejected, including an idempotencyKey inside the HTTP body. Missing reference means an absent property; null, undefined, and empty-string reference values are invalid.

| Field | Rule |
|---|---|
| providerId | 1–64 ASCII letters/digits/dot/underscore/hyphen, starting with a letter or digit; case sensitive |
| externalTransactionId, roundId, gameId, referenceExternalTransactionId | 1–128 ASCII letters/digits/colon/dot/underscore/slash/hyphen, starting with a letter or digit; case sensitive |
| playerId, walletId | Standard UUID with version 1–8 and RFC variant; normalize to lowercase |
| kind | BET, WIN, LOSS, REFUND, or ROLLBACK; OPENING is internal |
| money | Only amount and currency; amount is a nonnegative plain decimal string, at most two fractional places, within NUMERIC(20,2); currency must be BRL for this MVP |
| Idempotency-Key | 1–200 visible ASCII characters, without spaces; case sensitive; mandatory even if provider/external ID are available |

No identifiers or keys are trimmed. Reserve `__internal__` as the opening provider and the `internal:` key prefix. External input cannot use either. Identity-provider verification is deferred; provider syntax, wallet ownership, and reference identity checks remain mandatory.

BET/WIN/REFUND/ROLLBACK require positive amounts. LOSS requires exactly zero. BET cannot carry a reference. REFUND/ROLLBACK require one; WIN/LOSS may optionally reference a BET. Self-reference by provider external ID is invalid input. Partial reversals and references to ROLLBACK/OPENING are excluded.

Before accepting a new operation, validate that the wallet exists, belongs to the supplied player, and uses the supplied currency. Missing wallet is 404; mismatched wallet ownership is 400 INVALID_INPUT and currency is 400 CURRENCY_MISMATCH. These are preacceptance errors with no transaction row or idempotency reservation: the schema intentionally forbids transactions attached to a different wallet owner/currency. Validly addressed operations that violate financial/reference rules are durable REJECTED outcomes instead. Replay/conflict resolution on an existing key takes precedence over mutable business conditions; request structure must still be valid.

## Canonical payload hash

Algorithm v1 is SHA-256 over UTF-8 canonical JSON, persisted as 64 lowercase hexadecimal characters:

1. Validate and copy only the business fields above.
2. Normalize money to exactly two decimal places without rounding; normalize UUID casing.
3. Omit an absent reference. Preserve case in provider/external/round/game identifiers.
4. Recursively sort object keys by their ASCII order, including money.amount and money.currency. Serialize strings using JSON.stringify, with no whitespace.
5. Hash the resulting JSON bytes.

The key, generated transaction ID, timestamps, messageId, HTTP headers, correlation/causation IDs, SQS attributes, and replay flags are excluded. Transport metadata belongs outside the business body; it is not silently accepted as extra business fields. Amounts `25`, `25.0`, and `25.00` are equivalent; a changed game, round, wallet, player, kind, amount, provider, external ID, or supplied reference changes the hash. The BRL-only boundary rejects other currencies before hashing.

The golden test vector is the BET example from CHALLENGE.md. Its canonical payload hashes to `629836932b79106b99523d06a1e7fa80689b0ea1e1c47aa3f0a5a2c87d0c4344`. The exact canonical JSON is fixed in tests/unit/wager-contract.test.ts. Do not change v1 normalization silently; a future change requires explicit hash-version persistence and migration/backward-compatibility handling.

## Uniqueness and replay

The database remains authoritative for both global idempotency-key uniqueness and `(providerId, externalTransactionId)` uniqueness. The recommended key is `<providerId>:<externalTransactionId>`, but it is not generated automatically.

| Existing identity | Outcome |
|---|---|
| Same key, same normalized payload hash | Return the existing committed result with idempotentReplay true; no balance movement or new integration event |
| Same key, different normalized hash | 409 IDEMPOTENCY_CONFLICT; no effects and no details about the original operation |
| Different key, existing provider/external ID | 409 EXTERNAL_TRANSACTION_CONFLICT, even if the payload is identical; no key aliases |
| No matching identity | Accept and execute once through the shared use case |

If both uniqueness rules conflict, the existing-key check takes precedence. A hash includes provider/external ID, so reusing a key for another provider or operation is a conflict. The adapter queries both identities in one database statement, prioritizes the key, and repeats resolution after acquiring the wallet lock. A cross-wallet uniqueness-race loser fully rolls back before reloading the committed winner in a fresh context. No winner visible after a constraint collision is a transient failure, never permission to apply again. Terminal results and observed balances are immutable across restarts. Resolution is implemented in the PostgreSQL adapter, not the request-preparation function.

## Results and HTTP mapping

Persist `ProcessingResult` in the existing transaction result JSONB column in the same SQL commit as the status and financial records. It contains transactionId, status, and balance; REJECTED/FAILED additionally require failureCode. All money is `{ amount: string, currency: string }`. Submission adds only idempotentReplay, which is not stored in the result.

| Submission outcome/error | HTTP | Retry behavior |
|---|---|---|
| PROCESSED | 200 | Done; identical retry returns the original result |
| PENDING / PENDING_REFERENCE | 202 | Accepted durably; poll a lookup; identical retry does not run processing again |
| REJECTED | 422 | Terminal business result; identical retry returns the same rejection |
| FAILED | 500 | Terminal proven permanent infrastructure result; do not automatically retry the operation |
| Malformed input / money / unsupported currency | 400 | Correct input; no accepted operation exists |
| Missing wallet or transaction | 404 | Correct identity; no accepted submission for a missing wallet |
| Idempotency or external-ID conflict | 409 | Investigate identity/payload; no new effects |
| Transient infrastructure / exhausted bounded SQL retries | 503 | Retry with the exact same key and payload; commit may already have happened if the response was lost |
| Unexpected programming/storage error | 500 | No fabricated business rejection; inspect logs and query before retrying |

Known request errors use `{ statusCode, code, message }`. Accepted outcomes use transactionId/status/balance/failureCode instead. In particular a 500 terminal FAILED body is distinguishable from a 500 STORAGE_FAILURE/INVALID_TRANSACTION_STATE error without an accepted result. Responses and logs must not expose SQL, raw financial payloads, secrets, or another operation's details.

Both transaction lookup endpoints return 200 for an existing record regardless of status, and 404 TRANSACTION_NOT_FOUND otherwise. TransactionView includes normalized business fields, saved outcome fields, resolved reference ID or null, and ISO timestamps (processedAt is null unless PROCESSED). Lookups omit idempotentReplay, idempotencyKey, payloadHash, and the raw result wrapper. Internal OPENING records are readable for audit; the view kind therefore includes OPENING while the submission payload excludes it. Current balance comes from the wallet endpoint, never a historical result substitution.

For example, a BET processed at balance 75.00 continues to return 75.00 on replay after a later WIN raises the wallet to 100.00. Rejections likewise retain their original observed balance. Pending results are snapshots of the most recently committed lifecycle outcome: the acceptance snapshot can be replaced once by a later terminal outcome, after which it is immutable. A retry does not itself change status, reset a deadline, schedule another job, or emit another event. PENDING is reserved for a durably accepted asynchronous operation; ordinary synchronous execution begins PENDING internally and commits PROCESSED, REJECTED, or PENDING_REFERENCE.

## Domain outcomes and failure codes

| Code | Meaning / disposition |
|---|---|
| INVALID_INPUT, INVALID_MONEY, INVALID_TRANSACTION | Preacceptance contract validation; 400 |
| CURRENCY_MISMATCH | Operation/wallet or unsupported input currency; 400 before acceptance; reference currency mismatch uses REFERENCE_MISMATCH |
| WALLET_NOT_FOUND, TRANSACTION_NOT_FOUND | Missing resource; 404 |
| IDEMPOTENCY_CONFLICT, EXTERNAL_TRANSACTION_CONFLICT | Identity conflict; 409, no new outcome |
| INBOX_CONFLICT | Existing consumer/message ID has a different canonical envelope-data hash; permanent delivery conflict, transferred to DLQ |
| INSUFFICIENT_FUNDS | BET cannot be debited; durable REJECTED, 422 |
| REVERSAL_INSUFFICIENT_FUNDS | Reversal debit would make balance negative; durable REJECTED, 422 |
| BALANCE_LIMIT_EXCEEDED | Otherwise valid credit exceeds NUMERIC(20,2) balance capacity; durable REJECTED, 422; never truncate/round |
| REFERENCE_MISMATCH | Wrong reference identity, kind, ownership, round, currency, or full-reversal amount; durable REJECTED, 422 |
| REFERENCE_NOT_PROCESSED | Referenced operation is terminal REJECTED/FAILED; durable REJECTED, 422. A nonterminal reference waits instead |
| REFERENCE_EXPIRED | Still waiting at the absolute reference deadline; durable REJECTED, 422 |
| ALREADY_REVERSED | Another processed reversal of the same kind already targets that reference; durable REJECTED, 422 |
| PERMANENT_INFRASTRUCTURE_FAILURE | Proven permanent failure after safe financial rollback; durable FAILED only when the database can record it; 500 |
| STORAGE_UNAVAILABLE | Transient failure or exhausted bounded SQL retries; 503, do not manufacture FAILED |
| STORAGE_FAILURE, INVALID_TRANSACTION_STATE | Unexpected storage error or attempted terminal-state transition; 500, programming/operational diagnosis |

ALREADY_REVERSED is per reference and reversal kind: the challenge permits one REFUND and one ROLLBACK targeting the same BET. Rejected attempts do not consume a successful reversal slot. A ROLLBACK of REFUND is a debit and may itself be rejected for insufficient funds. Independent WIN/LOSS outcomes per round are allowed; no undocumented round-closing rule is introduced.

## Reference lifecycle

Resolve references by `(providerId, referenceExternalTransactionId)`, then validate player, wallet, currency, round, kind, full reversal amount where required, and non-self-reference. Game ID is hashed but is not an additional reference constraint in this challenge.

- Missing reference or a matching PENDING/PENDING_REFERENCE reference: persist PENDING_REFERENCE with no ledger or balance change. Emit WagerTransactionPendingReference only on first entry into this state.
- Matching PROCESSED reference: apply the operation once. WIN/LOSS may reference only BET; REFUND only BET; ROLLBACK only BET/WIN/REFUND.
- Known reference mismatch: reject immediately with REFERENCE_MISMATCH, even if the reference is still pending.
- Matching reference terminal REJECTED/FAILED: reject with REFERENCE_NOT_PROCESSED.
- Self-reference is invalid input. Longer reference cycles cannot be processed and expire under the same policy.

The reference worker uses a **24-hour absolute TTL from first durable acceptance**. Initial retry is one second later; subsequent durable missing/nonterminal checks back off 2, 4, 8, … seconds, capped at five minutes. completedAttempts counts worker reference checks, excluding the initial submission and infrastructure failures. Reference attempts and nextAttemptAt are persisted. The final nextAttemptAt is clipped to the original expiresAt; duplicates and service restarts never extend it. The policy uses the database clock in future persistence integration.

Once the TTL has elapsed, an operation still PENDING_REFERENCE is rejected before another attempt to apply it, even if the reference appeared just before the deadline but was not processed by this worker in time. This bounded waiting tradeoff is deliberate. A late-running worker records the expiry on its next run; lookups/replays report the last persisted status until then. Expiry emits WagerTransactionRejected without ledger or balance changes. A reference retry is internal continuation of the same transaction, not a fresh submission through the idempotency gate.

## Infrastructure retry and recovery policies

These policies are specified here for implementation in their agreed steps:

- PostgreSQL deadlock/serialization/lock-timeout retries restart the complete SQL transaction, at most three total attempts (initial plus two retries), with 25–100 ms jittered delay. Exhaustion returns 503. Other connectivity errors return 503 for caller/broker retry. Constraint violations are classified explicitly; business conflicts do not consume an infrastructure retry budget. An uncertain commit is retried only through persisted idempotency resolution.
- SQS uses the configured FIFO input/DLQ with maxReceiveCount 5, initial visibility 30 seconds, and long polling 20 seconds. Transient failures use exponential visibility backoff starting at one second and capped at five minutes; extend visibility during active work. Delete only after committed inbox/outcome state. Durable PROCESSED/REJECTED/FAILED and accepted PENDING_REFERENCE are acknowledged; reference work is owned by its durable worker. Malformed/permanently invalid messages go to DLQ, acknowledged only after successful DLQ transfer. Exhausted transient retries may reach DLQ without changing a transaction to FAILED.
- Inbox deduplication uses `(consumerName, messageId)`. Its hash is SHA-256 of canonical `{ type, data }` with normalized business data and the explicit idempotencyKey, excluding envelope timestamps/correlation metadata. Reusing messageId with a changed key or business payload is a permanent message conflict; never treat it as a safe replay. Different message IDs still converge through transaction idempotency.
- Outbox retries start at one second, double to five minutes, and continue without a terminal attempt limit, so a confirmed event is never discarded during an extended broker outage. Claims use durable leases (initially 60 seconds) that another publisher can reclaim after expiry. Preserve the eventId on every publication; publish duplicates are possible after crashes, so consumers must deduplicate. Mark published only after broker confirmation.
- SIGTERM stops intake and background polls and drains current work for 25 seconds. Receipt release and database close then have separate five-second bounds; Compose allows 40 seconds. Abandoned handlers cannot later acknowledge/retry/dead-letter a released delivery. Only committed input is acknowledged. Never publish before commit. Interrupted reference work rolls back; outbox claims recover after lease expiry. See [worker recovery](RECOVERY_WORKERS.md).
- DLQ recovery is an explicit operational redrive after fixing the cause, retaining original business identity and key. Never rewrite ledger rows or reopen terminal transactions. Proven permanent FAILED outcomes require operator investigation; transient retry exhaustion alone is not proof of permanence.

## Step 1 acceptance

Unit tests fix the canonical hash vector, normalization equivalence, meaningful field changes, key validation, reserved namespaces, invalid references, detached replay response copies, distinct HTTP statuses, exponential retry capping, absolute TTL, and invalid scheduling state. These tests define the contract; they do not claim persistent idempotency or concurrency safety. Steps 2–5 must prove those guarantees against PostgreSQL before steps 6–8 expose and distribute processing.
