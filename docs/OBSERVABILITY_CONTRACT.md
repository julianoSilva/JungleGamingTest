# Reconciliation and observability contract — version 1

MVP-11.1 fixes the behavior below. MVP-11.2 implements the read-only reconciliation endpoint; shared logging and metrics instrumentation/export follow in MVP-11.3/MVP-11.4, including discrepancy warnings/counters. Operational acceptance is MVP-11.5. Existing health endpoints and ad hoc JSON logs do not imply those later tasks are complete. Authentication follows completion of MVP-11 and MVP-12.

## Reconciliation HTTP contract

`POST /wallets/:walletId/reconciliation` performs an audit read. It does not repair data, create a transaction, reserve an idempotency key, or enqueue an event. No Idempotency-Key is required; a supplied key has no effect. Repeating a check reads a new snapshot and can return a different result after intervening commits.

The walletId uses the existing UUID validation/normalization. No query parameters are accepted. The request body may be absent or an empty JSON object; reject other bodies and fields with INVALID_INPUT. An optional X-Correlation-Id follows the wager endpoint's existing rule: exactly one header when supplied, 1–128 visible ASCII characters. Generate one if absent and return X-Correlation-Id on completed checks and handled errors after correlation resolution. Reject duplicate/invalid correlation headers; use a generated safe ID for error logging rather than reflecting invalid content.

Return exactly these fields on a completed check:

```json
{
  "walletId": "0192f291-27dd-7d3f-8071-5f8685deef37",
  "storedBalance": { "amount": "975.00", "currency": "BRL" },
  "calculatedBalance": { "amount": "975.00", "currency": "BRL" },
  "difference": { "amount": "0.00", "currency": "BRL" },
  "consistent": true,
  "checkedEntries": 42
}
```

| Field | Definition |
| --- | --- |
| walletId | Normalized ID of the existing wallet |
| storedBalance | Wallet balance in the same snapshot as the ledger aggregation |
| calculatedBalance | Sum of every committed CREDIT minus every committed DEBIT for that wallet, including OPENING |
| difference | storedBalance minus calculatedBalance; positive means the stored balance is higher |
| consistent | True exactly when the difference is zero |
| checkedEntries | Count of all ledger rows included in the sum; no pagination or status-based filtering |

Amounts are exact plain decimal strings with two fractional places, no exponent, and canonical zero `0.00`, never `-0.00`. Use PostgreSQL numeric aggregation and exact decimal/string arithmetic, never JavaScript number arithmetic for amounts. The wallet's currency is used for all three amounts; existing database constraints enforce ledger currency ownership.

Diagnostic calculatedBalance and difference may be negative, or exceed a normal wallet amount's NUMERIC(20,2) range when examining inconsistent data. Do not clamp, round, or reject a discrepancy merely because a diagnostic result cannot fit the normal wallet Money input range. Keep exact signed diagnostic serialization separate from wallet creation/movement validation. checkedEntries is a nonnegative safe JSON integer; an unrepresentable count is STORAGE_FAILURE, never a rounded count or partial report.

Examples:

| Stored | Calculated | Difference | consistent | Meaning |
| --- | --- | --- | --- | --- |
| 0.00 | 0.00 | 0.00 | true | An existing zero-funded wallet with no ledger rows has checkedEntries 0 |
| 100.00 | 100.00 | 0.00 | true | Opening credit alone reconciles |
| 100.00 | 90.00 | 10.00 | false | Stored balance exceeds ledger reconstruction |
| 80.00 | 100.00 | -20.00 | false | Stored balance is below ledger reconstruction |

### Snapshot, status, and failure behavior

Read the wallet, full ledger sum, and row count in one PostgreSQL statement under its MVCC statement snapshot. A read-only REPEATABLE READ transaction is an acceptable equivalent if more than one statement becomes necessary. Separate READ COMMITTED queries are not equivalent: a wager may commit between them and produce a false mismatch. Do not take a financial wallet write lock to reconcile. A result describes its read snapshot, not a promise that no later movement occurred before HTTP delivery.

Use a bounded database statement timeout of five seconds and bounded connection acquisition. Do not return partial aggregates after a timeout or unavailable database. PostgreSQL/connection failures follow the existing safe storage-error classification.

| Outcome | HTTP | Response/side effects |
| --- | --- | --- |
| Existing, consistent wallet | 200 | Report above; no financial writes |
| Existing, inconsistent wallet | 200 | Same report with consistent false and signed difference; warning log plus discrepancy counter, no financial writes |
| Invalid UUID, body, query, or correlation header | 400 | Existing `{ statusCode, code: "INVALID_INPUT", message }` error format |
| Missing wallet | 404 | WALLET_NOT_FOUND; do not represent an absent wallet as an empty ledger |
| Transient connection/query timeout or storage outage | 503 | STORAGE_UNAVAILABLE; no fabricated report |
| Unexpected storage/serialization error | 500 | STORAGE_FAILURE with a safe message |

A completed mismatch is an audit finding rather than an HTTP transport failure. Every completed mismatching check emits its own warning and increments the discrepancy counter; that counter measures observations, not distinct broken wallets. No balance, ledger, transaction, inbox, outbox, retry schedule, or persisted reconciliation history changes. Logging and process metrics are the only audit side effects.

## Structured logging contract

Emit one JSON object per line through a small shared logger. Domain objects and financial decisions do not depend on a concrete logging library. A logging failure must not change a successful financial result, cause rollback, trigger another debit, or turn a committed message into a DLQ candidate. A safe fallback can report logger failure without including the original payload.

Every application operational record has timestamp (UTC ISO milliseconds), level (debug/info/warn/error), event (a fixed application event name), service (api/worker), and these context fields: correlationId, messageId, transactionId, walletId, providerId. Use JSON null when a field is not yet known or does not apply; never manufacture a transaction/message identity. Add only allowlisted safe fields such as source, stage, status, kind, code, attempt, durationMs, idempotentReplay, consistent, and checkedEntries. Monetary values and difference amounts remain in the reconciliation response, not logs.

| Stage | Context rule |
| --- | --- |
| HTTP request | Use validated/synthesized correlationId; messageId is null; resource IDs come from validated input or loaded records |
| SQS processing | messageId is the validated application envelope ID; preserve its correlationId; brokerMessageId is a separate optional field |
| Malformed SQS input | Keep unavailable application identities null; generate a safe correlationId for diagnosis and include brokerMessageId if known |
| Reference continuation | Preserve the accepted pending event's correlationId; transactionId is the original transaction; messageId is null when the original application message ID is not durably recoverable; causationId is the original transaction ID |
| Outbox publication | Use persisted event correlationId and causationId; eventId identifies publication; do not call the event ID a messageId; use transactionId/providerId only when present in the stored event data |
| Reconciliation | Include correlationId and walletId; providerId, messageId, and transactionId are null |
| Startup, scrape, polling, and shutdown | Include known context; unrelated identity fields are null |

SQS already defaults correlationId to its application messageId when absent; keep that behavior. Never derive correlation from a financial payload hash or idempotency key.

Use stable lifecycle events: wager_committed, wager_replayed, processing_failed, sqs_acknowledged, sqs_ack_failed, retry_scheduled, dlq_send_confirmed, reference_checked, outbox_published, outbox_publish_failed, reconciliation_completed, reconciliation_discrepancy, dependency_check_failed, metrics_scrape_failed, worker_shutdown, and observability_failed. Infrastructure detail events may use a documented fixed name, not user-supplied text. A discrepancy produces one reconciliation_discrepancy warning instead of a duplicate completion log.

Log committed business success/status changes only after the owning database transaction has committed. An SQL retry that later rolls back does not generate wager_committed. Replays use wager_replayed, not wager_committed. A durable pending-reference check logs reference_checked without another status-change event when status stays pending. Broker ACK, DLQ send, and publication confirmations are separate from financial commit; unknown confirmation logs failure/uncertainty, never confirmed success. Log a reference worker's terminal transition after its commit even though no new HTTP request occurred.

Never log request bodies, complete SQS/event envelopes, balances, ledger movements, request hashes, idempotency keys, passwords, tokens, Authorization headers, connection strings, receipt handles, raw SQL/parameters, or raw exception objects/messages/stacks that can embed those values. Error records contain allowlisted application codes, known SQLSTATE/network codes, or UNKNOWN_ERROR. Strip unexpected extra fields and bound/sanitize string values so identifiers cannot inject extra lines or override timestamp/level/event. Correlation and validated IDs are permitted diagnostic identifiers, not metric labels.

## Metrics contract

Export Prometheus text format. Names below use the `wagering_` prefix. Counters/histograms belong to the process that observes the operation and reset on restart. They are best-effort operational telemetry, not a durable accounting ledger: process death between commit and instrumentation can omit an observation. No claim of exactly-once metrics across crashes is made. Persisted state and reconciliation remain authoritative.

| Metric | Type | Labels | Counting/measurement rule |
| --- | --- | --- | --- |
| wagering_transaction_outcomes_total | Counter | source, kind, status | Increment after a newly accepted status or a subsequent status transition commits. Include OPENING. A pending acceptance followed by completion counts once under each status; it is not two distinct transactions |
| wagering_transactions_current | Gauge | kind, status | Database count of current transaction rows, including OPENING; durable snapshot, not summed transitions |
| wagering_duplicates_total | Counter | source, layer | Increment once for an identical saved-result replay; layer is inbox when an already-completed delivery is replayed, otherwise transaction. A delivery matching both increments only inbox |
| wagering_retries_total | Counter | stage | Increment once when another SQL attempt actually starts, or a durable reference/outbox retry schedule or SQS visibility retry is confirmed. Initial acceptance/initial delivery is not a retry |
| wagering_lock_conflicts_total | Counter | operation, reason | Increment on observed SQL lock_timeout, deadlock, or serialization_failure, including attempts later recovered; SKIP LOCKED misses are not lock conflicts |
| wagering_dlq_sends_total | Counter | reason | Increment only after application DLQ SendMessage confirmation; unknown sends do not count as confirmed, confirmed duplicate sends may count again |
| wagering_processing_duration_seconds | Histogram | source, outcome | Measure each shared wager execute/resume invocation through its final commit/replay/error, including bounded internal SQL retries; exclude SQS receive wait, ACK, and outbox send |
| wagering_outbox_pending | Gauge | none | Count all unpublished rows, including leased/not-yet-due events |
| wagering_outbox_oldest_age_seconds | Gauge | none | max(0, database now minus oldest unpublished occurred_at); zero for empty backlog |
| wagering_outbox_publish_delay_seconds | Histogram | none | Event occurred_at to broker-confirmed publication subsequently recorded by this lease owner; observe only after published_at update succeeds |
| wagering_outbox_send_attempts_total | Counter | outcome | Each broker send completed with confirmed or error result; DB completion failure is distinct from broker confirmation |
| wagering_reference_pending | Gauge | none | Count PENDING_REFERENCE rows, including future and currently due retries |
| wagering_reference_due | Gauge | none | Count pending-reference rows with next_attempt_at null or <= database now |
| wagering_reconciliations_total | Counter | result | One per attempted valid audit read: consistent, discrepancy, or error; malformed input is excluded |
| wagering_reconciliation_discrepancies_total | Counter | none | One per completed inconsistent check; no additional increment for a logger/export failure |

The process that accepts a funded opening records source opening; an unfunded wallet creates no OPENING transaction and no transaction-outcome increment. Ordinary source values are http, sqs, reference, opening; the duration histogram excludes opening because it measures wager execution/continuation. An unchanged pending-reference check increments no transaction outcome. A replay increments no transaction outcome even when the saved result is REJECTED or PENDING_REFERENCE. A failed/rolled-back SQL attempt increments no committed outcome. FAILED is counted only if a proven durable FAILED transition actually exists; infrastructure errors do not manufacture one.

Retry stage values are sql, sqs, reference, outbox. Reference/outbox retry increments occur after scheduling commits; a successful reference resolution is not a scheduled retry. SQL retries within reference work can increment sql without consuming durable reference attempts. SQS ACK recovery increments sqs only if the visibility retry succeeds; aborted receipt actions do not increment it. Natural broker redelivery and broker-managed redrive are not directly observable confirmation events and do not increment application retries/DLQ sends merely because they might have happened. Distinct envelope IDs replaying the same transaction count as transaction duplicates, not inbox duplicates; conflicting keys/envelopes are errors rather than identical duplicates.

All label values are bounded application enums: kind is OPENING/BET/WIN/LOSS/REFUND/ROLLBACK; status is PENDING/PENDING_REFERENCE/PROCESSED/REJECTED/FAILED; layer is inbox/transaction; operation is wager/reference; lock reason is lock_timeout/deadlock/serialization_failure; processing outcome is processed/rejected/pending/pending_reference/replayed/failed/error. The duration outcome of any saved-result replay is replayed regardless of the saved status. Outbox send outcome is confirmed/error. DLQ reason is a known permanent application validation/conflict code or RETRY_EXHAUSTED; unrecognized values map to UNKNOWN_ERROR.

Use processing-duration buckets of 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30 seconds plus +Inf; publication-delay buckets are 0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 300, 900, 3600, 86400 seconds plus +Inf. Timing uses a monotonic clock for local execution durations; durable lag/delay uses database timestamps and clamps negative clock-skew results to zero. Amounts never become metric values. Request paths, exception text, correlation/message/transaction/wallet/provider/player IDs, event IDs, queue URLs, and external IDs are forbidden label values.

### Export and multi-instance behavior

The API exposes GET /metrics on its existing HTTP port. Each worker exposes GET /metrics through a minimal separate HTTP listener on WORKER_METRICS_PORT, default 3001. Multiple host workers require different published ports; Compose instances may share the internal port on their own container addresses. Each exporter serves only its own in-memory counters/histograms plus read-only database gauges. Exporter shutdown closes its listener within the existing worker cleanup budget. No new Prometheus/Grafana service is required for the MVP; curl or a compatible scraper can read the endpoints.

For every scrape, query all durable gauges in one statement snapshot using one database clock, with a two-second query deadline and bounded connection acquisition. A storage failure returns HTTP 503 with a safe error, logs metrics_scrape_failed, and does not expose stale/zero gauges as a successful scrape. Successful scrapes return HTTP 200 with Prometheus text content type. Scrape/health requests do not increment wager, duplicate, retry, or reconciliation metrics. Metrics collection does not mutate financial data or gate financial processing; exporter failure cannot cause a financial operation to fail or retry.

Scrape every process separately and attach instance/service target labels at the scraper. Sum counter rates across processes; do not sum replicated database-wide gauges from every exporter, which would multiply totals. Select one target or use max across identical database targets for global backlog/current-state gauges. Document scrape-time skew between targets; each individual gauge set is snapshot-consistent. Local operational endpoints remain unauthenticated until the AUTH phase; bind/publish them for local development and document their future access policy in AUTH-01.

After a process restart, counters and histogram observations reset; current transaction/backlog gauges recover from PostgreSQL. A single event may have more than one confirmed send attempt after uncertainty, but only the lease owner successfully recording published_at records publication delay. SQS automatic DLQ redrive cannot be reconstructed as application send counts; queue-depth monitoring is a separate concern.

## Health and implementation acceptance

Keep GET /health/live process-only with no dependency I/O. Keep GET /health/ready dependent on PostgreSQL plus all configured SQS queues, with bounded checks and sanitized 503 results when unavailable. A backlog, a rejected wager, or an observed reconciliation discrepancy does not by itself make readiness fail. Do not add a dependency on Keycloak before AUTH work.

MVP-11.2 must prove exact positive/negative/zero reports, opening and empty-ledger counts, read-only mismatch behavior, validation/storage errors, and concurrent-commit snapshot consistency. Inconsistency fixtures must be confined to disposable test databases; never weaken production ledger/financial safeguards for observability.

MVP-11.3 must prove JSON/context/redaction and post-commit/rollback/replay event semantics. MVP-11.4 must prove counters/histograms/labels, durable gauge snapshots, empty backlog, scrape failures, per-process worker export, and restart behavior. MVP-11.5 combines these with real PostgreSQL/LocalStack recovery, contention, health checks, and instrumentation-failure tests. These later tasks, rather than this contract document, establish runtime acceptance.
