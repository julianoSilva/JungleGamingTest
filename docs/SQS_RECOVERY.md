# SQS consumption and recovery

Step 5.5 brought consumer recovery forward, Step 6 exposes wagering HTTP over the same ProcessWager use case, and Step 7 hardens the fleet and bounded shutdown/receipt lifecycle. Business/provider/reference validation is unchanged. Authentication remains deferred.

## Run locally

```powershell
bun run infra:up
bun run db:migrate
bun scripts/setup-queues.ts
bun run dev:worker
```

The Nest worker context owns its PostgreSQL ORM, SQS client, and polling loops. Start it after provisioning input, DLQ, and event FIFO queues. Alongside intake it runs [reference retries and outbox publication](RECOVERY_WORKERS.md). The Docker worker service runs this entry point.

Input uses the WagerTransactionRequested envelope in CHALLENGE.md: messageId, type, occurredAt, and data. occurredAt is a valid UTC ISO timestamp with milliseconds; it is transport metadata, never the authoritative financial clock. Optional correlationId is carried through logs/events. data.idempotencyKey is extracted separately; the remaining data is validated with the same request normalizer used by direct application submissions. Unknown fields and external OPENING/internal-provider identities are rejected.

## Atomic inbox protocol

1. Start the SQL transaction and claim `(consumerName, messageId)` with INSERT ON CONFLICT, then lock that inbox row. The consumer name is `wager-transactions-v1`.
2. Compare the inbox hash: SHA-256 of canonical `{ type, data }`, with normalized business fields and the explicit idempotencyKey. Envelope timestamp, correlation metadata, and messageId are excluded. Changing the key under the same messageId is INBOX_CONFLICT, even when the business hash is unchanged.
3. Resolve transaction idempotency, then lock/process the wallet only for a fresh operation. Inbox locks precede wallet locks. Persist financial outcome, balance, ledger, reference retry schedule if applicable, outbox, and inbox processedAt in the same SQL transaction.
4. Only after commit resolves successfully, delete the SQS message. A processed inbox replay returns the saved transaction outcome and preserves its original processedAt. Different message IDs for the same business operation create separate completed inbox records but converge on one financial effect.

If transaction uniqueness wins on another wallet, the losing SQL transaction first rolls back its inbox claim and financial work. Winner resolution reclaims/completes the inbox in a fresh transaction. A missing saved result or inconsistent processed inbox fails closed instead of rerunning accepted financial work. No in-memory deduplication cache or FIFO deduplication window is the correctness guarantee.

## Delivery outcomes

| Outcome | Queue action |
|---|---|
| PROCESSED, REJECTED, FAILED | Commit inbox/outcome, then acknowledge |
| PENDING_REFERENCE | Commit inbox and durable retry schedule, then acknowledge; the reference worker owns continuation |
| Invalid envelope/business input, missing wallet, identity/inbox conflict | Send the original message to DLQ with a FailureCode attribute; acknowledge source only after DLQ send succeeds |
| Transient or unexpected storage/processing fault | Roll back; do not acknowledge; schedule visibility backoff |
| Fifth processing failure | Move to DLQ with RETRY_EXHAUSTED; never invent a terminal FAILED record merely because retries ran out |
| Lost acknowledgement / crash after commit | Visibility expiry redelivers; persistent inbox/transaction replay causes no duplicate financial effect or event |

A failed or uncertain DeleteMessage confirmation is a transport acknowledgement failure, not a processing rejection. It logs sqs_ack_failed and attempts a short safe redelivery delay; it never explicitly creates a new DLQ copy of a committed outcome. The original message may already be gone. Broker redrive remains the final retry bound if deletion keeps failing, and any later operational redrive must still preserve the original business identity.

The provisioned broker redrive policy is also maxReceiveCount 5. Explicit DLQ transfer retains the original body/group and uses the original broker MessageId as FIFO deduplication ID, reducing duplicate DLQ copies if transfer succeeds but source deletion fails. DLQ handling remains at-least-once, so operational redrive must preserve business identities.

## Visibility and shutdown

Production defaults are one active message per consumer instance, 20-second long polling, 30-second initial visibility, and a heartbeat every ten seconds while processing. Retry visibility doubles from one second and caps at five minutes. Receipt-control/DLQ operations have bounded request timeouts; errors are logged without financial payloads or SQL.

Shutdown aborts intake/long polling while allowing current processing to commit and acknowledge. The Nest runtime allows a 25-second drain period. On expiry it abandons the current receipt and attempts visibility release with a separate five-second cleanup bound, then destroys the SDK client and gives database close its own five-second bound. It does not await an unresolved handler again after the deadline. Shutdown is idempotent. Docker Compose gives workers 40 seconds to accommodate the normal maximum 35-second application shutdown budget. If the broker cannot confirm release, natural visibility expiry remains the recovery path.

One SqsReceipt object owns each delivery's heartbeat, retry visibility, acknowledgement, and release. Operations are serialized. Release sets the abandoned flag synchronously and stops new heartbeats; queued/later acknowledgement, retry, or DLQ handling from the old handler is suppressed. A heartbeat already in flight finishes before visibility is returned to zero. If an acknowledgement was already sent and succeeds, release does not manipulate the deleted receipt. Work finishing or throwing after abandonment cannot acknowledge or dead-letter a delivery another consumer now owns. Only one poll is allowed per consumer instance; fleet concurrency uses separate instances/processes.

Acknowledgement never precedes commit. A broker poll outage keeps the loop alive with bounded delay rather than silently stopping consumption. Linux deployment uses Nest's enabled shutdown signal hooks; Windows subprocess tests request application close over IPC to exercise the same actual Nest lifecycle with short test deadlines.

Structured success/retry/DLQ logs include available correlationId, application messageId, brokerMessageId, walletId, providerId, and transactionId/status for acknowledged outcomes. No amount, full payload, SQL parameters, or credentials are logged. Full metrics remain MVP-11.

## Recovery tests

```powershell
$env:TEST_DATABASE_URL = 'postgresql://wagering:wagering@localhost:5432/wagering'
$env:TEST_SQS_ENDPOINT = 'http://localhost:4566'
bun run test:sqs
# Or run all unit, PostgreSQL, concurrency, and recovery suites:
bun test
Remove-Item Env:TEST_DATABASE_URL, Env:TEST_SQS_ENDPOINT
```

Tests opt in only when both variables are present. The database role needs CREATE DATABASE. Recovery tests require a localhost LocalStack endpoint, create random `wager_test_*` databases and `wager-test-*.fifo` queues, and clean them up. They do not purge the application database or queues. Test visibility/retry caps are shortened to keep execution bounded; production defaults remain unchanged.

Baseline coverage includes atomic commit/ack, duplicate application IDs under different FIFO groups, distinct deliveries of one operation, direct/HTTP/queue identity sharing, inbox conflicts, malformed input versus business rejection, pending-reference acceptance, rollback at inbox completion, retry exhaustion/DLQ, heartbeat/drain, and the actual Nest runtime lifecycle. A localhost fault-injection proxy temporarily returns unavailable before forwarding to real LocalStack, exercising transport recovery without stopping the user's service.

Separate Bun consumer processes are killed at observed PostgreSQL checkpoints before commit and after commit/before acknowledgement. The original SQS message then becomes visible and a replacement consumer receives it from the actual queue. Every final wallet is audited against its ledger; committed inbox timestamps and outbox IDs must remain unchanged on post-commit redelivery.

Step 7 adds three continuous consumer subprocesses, each with independent ORM/SDK resources, processing 50 duplicate deliveries and competing bets on distinct wallets. All three processes must be observed in real database contention before the duplicate workload is released; distinct FIFO groups and random broker deduplication IDs prevent reliance on broker ordering/deduplication. Tests audit wallet/ledger equality, transaction ledger cardinality, and no incomplete inbox records after every scenario.

Hardening cases force a never-settling post-commit handler and an open blocked SQL transaction through bounded Nest shutdown, prove another consumer can safely replay/apply the returned receipt, and verify graceful stop drains its current message without taking the next same-group message. SDK middleware injects lost/delayed confirmations around actual LocalStack requests, covering heartbeat/release/completion races, an already in-flight acknowledgement, lost deletion before/after the broker accepts it, and DLQ transfer failure before/after confirmation. Original messages must remain recoverable and no duplicate financial effects or spurious DLQ records may appear. This is correctness/failure testing, not a throughput benchmark.

## Delivery status and DLQ recovery

Steps 6–8 are complete, including automatic pending-reference continuation and concurrent outbox publication with publisher crash recovery. Reconciliation, metrics and combined operational acceptance are complete. Actual multi-instance/container-signal checks and the fresh demo passed in MVP-12.2/MVP-12.3. Final revision sign-off remains MVP-12.5; see [OPERATIONS.md](OPERATIONS.md) for DLQ inspection and controlled replay.

For a DLQ redrive, fix the underlying cause and resend using the original valid business key and identities. Do not change a key to bypass an already accepted result, reopen terminal transactions, or edit ledger rows. Conflicting or permanently FAILED operations require investigation rather than blind retries.
