# Structured operational logging

MVP-11.3 uses one shared JSON logger for HTTP processing, database failures, SQS intake/receipts, pending-reference checks, outbox publication, reconciliation, readiness failures, and worker shutdown. API and worker bootstrap/framework logs use the same format. [Metrics/export](METRICS.md) complement these records in MVP-11.4.

Each record is one JSON line. Normal output, including warning/error records, goes to stdout; the level field determines severity. If that sink throws, a minimal observability_failed record is attempted on stderr. Failure of either or both outputs is swallowed so observability cannot change financial processing or broker acknowledgement. This is best-effort operational output, not a durable audit ledger: a process killed between commit and logging may omit a record.

Every record includes timestamp (UTC ISO milliseconds), level, event, service (api/worker), correlationId, messageId, transactionId, walletId, and providerId. Unknown or inapplicable identities are JSON null. Optional fields are explicitly allowlisted; there is no arbitrary exception or object serialization.

```json
{"timestamp":"2026-12-01T12:00:00.000Z","level":"info","event":"wager_committed","service":"api","correlationId":"request-42","messageId":null,"transactionId":"0192f291-27dd-7d3f-8071-5f8685deef37","walletId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","providerId":"provider-a","source":"http","status":"PROCESSED","kind":"BET","idempotentReplay":false}
```

## Correlation and identity

The HTTP interceptor validates or generates X-Correlation-Id for all API routes and returns it in the response. AsyncLocalStorage isolates concurrent request contexts. Duplicate/invalid correlation headers are rejected without reflecting unsafe content. The shared error filter logs safe codes and uses a generated ID if failure precedes context resolution.

Wager execution explicitly passes its correlation metadata to the persistence port as well, so direct shared-use-case callers retain context. Funded wallet creation propagates HTTP correlation into its opening events; direct wallet-service callers default to wallet ID. Correlation metadata does not enter business hashes or idempotency identity.

For SQS, messageId is the validated application envelope ID, not the broker ID. brokerMessageId is a separate diagnostic field. Malformed input has null application identities and a generated correlation ID; its body is never logged. Reference checks recover correlation from the initial pending event and use the original transaction ID as causationId. They leave messageId null when it is not durably recoverable. Publication uses the stored event's correlation/causation and a separate eventId; it does not relabel that event ID as messageId. Some event payloads do not contain providerId, so publication leaves it null.

## Reading lifecycle events

| Event | Interpretation |
| --- | --- |
| wager_committed | Financial/status transaction committed, including deferred constraints; status can be PROCESSED, REJECTED, or PENDING_REFERENCE |
| wager_replayed | Existing saved result returned without a new financial outcome |
| retry_scheduled | SQL retry intention or confirmed SQS/reference/outbox retry scheduling; stage distinguishes them |
| processing_failed | Safe error at a named application/storage/HTTP/bootstrap stage; records at different stages can describe the same failure |
| sqs_acknowledged / sqs_ack_failed | Broker acknowledgement confirmed / not confirmed, separate from financial commit |
| dlq_send_confirmed | Application DLQ send returned confirmation; not a claim about automatic broker redrive |
| reference_checked | Durable reference check committed; unchanged pending status emits no additional wager_committed |
| outbox_published / outbox_publish_failed | Confirmed send subsequently recorded by the current lease owner / send or completion recording failed |
| reconciliation_completed / reconciliation_discrepancy | A consistent check / a mismatching check; a mismatch emits one warning instead of a duplicate completion record |
| dependency_check_failed | Readiness dependency check failed |
| worker_shutdown | Begin, forced cleanup, phase timeout/failure, or end of bounded shutdown |
| service_started / framework_event | Startup milestone / sanitized Nest framework event |

SQL attempts that roll back never emit wager_committed. Reference transition logs are emitted after their own commit. Receipt actions suppressed after abandonment do not claim an acknowledgement/retry. A stale outbox owner cannot claim outbox_published after another publisher replaced its lease. Unknown broker outcomes remain uncertain even if the side effect may have happened.

## Redaction and failure handling

The logger drops unrecognized fields, including financial amounts/balances, difference values, payloads, raw bodies, Authorization headers, secrets, hashes, idempotency keys, SQL/parameters, receipt handles, and raw exceptions. Known application/SQLSTATE/network error codes are allowed; arbitrary exception names/messages map to UNKNOWN_ERROR. Framework messages/stacks are intentionally replaced with generic framework events to avoid library error text exposing connection strings or payloads.

Identifier strings are limited to 200 characters and non-visible/non-ASCII characters are replaced before serialization. Caller-provided fields cannot replace the event, service, timestamp, or severity. Detailed financial discrepancies stay in the reconciliation response and database inspection, while logs include the wallet identity, consistency flag, and checked entry count.

For local diagnosis, filter JSON records by correlationId, then inspect transactionId, eventId, source, stage, and status. Follow financial commit separately from ACK/publication. Inspect PostgreSQL's durable transaction/inbox/outbox state if output was lost or confirmation was uncertain. No secret-bearing debug payload mode is provided.

The unit and real PostgreSQL/LocalStack logging suites verify redaction, concurrent context isolation, commit gating, rollback, SQL retry, replay, opening-event correlation, uncertain ACK, malformed DLQ input, reference/publication continuity, discrepancies, bootstrap error sanitation, and failure of both output sinks. The complete field/event semantics are fixed in [OBSERVABILITY_CONTRACT.md](OBSERVABILITY_CONTRACT.md).
