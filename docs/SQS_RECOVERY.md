# SQS consumption and recovery

Step 5.5 brought consumer recovery forward; Step 6 now exposes wagering HTTP endpoints over the same ProcessWager use case. The worker consumes the real FIFO input queue with unchanged business/provider/reference validation. Authentication remains deferred.

## Run locally

```powershell
bun run infra:up
bun run db:migrate
bun scripts/setup-queues.ts
bun run dev:worker
```

The Nest worker context owns its PostgreSQL ORM, SQS client, and polling loop. Start it after provisioning `wager-transactions.fifo` and `wager-transactions-dlq.fifo`. The event queue is provisioned too, but outbox publication remains Step 8. The existing Docker worker service runs this consumer entry point.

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
| PENDING_REFERENCE | Commit inbox and durable retry schedule, then acknowledge; continuation belongs to the later reference worker |
| Invalid envelope/business input, missing wallet, identity/inbox conflict | Send the original message to DLQ with a FailureCode attribute; acknowledge source only after DLQ send succeeds |
| Transient or unexpected storage/processing fault | Roll back; do not acknowledge; schedule visibility backoff |
| Fifth unsuccessful receive | Move to DLQ with RETRY_EXHAUSTED; never invent a terminal FAILED record merely because retries ran out |
| Lost acknowledgement / crash after commit | Visibility expiry redelivers; persistent inbox/transaction replay causes no duplicate financial effect or event |

The provisioned broker redrive policy is also maxReceiveCount 5. Explicit DLQ transfer retains the original body/group and uses the original broker MessageId as FIFO deduplication ID, reducing duplicate DLQ copies if transfer succeeds but source deletion fails. DLQ handling remains at-least-once, so operational redrive must preserve business identities.

## Visibility and shutdown

Production defaults are one active message per consumer instance, 20-second long polling, 30-second initial visibility, and a heartbeat every ten seconds while processing. Retry visibility doubles from one second and caps at five minutes. Receipt-control/DLQ operations have bounded request timeouts; errors are logged without financial payloads or SQL.

Shutdown aborts intake/long polling while allowing current processing to commit and acknowledge. The Nest runtime allows a 25-second drain period; on expiry it attempts to stop visibility heartbeats, release the receipt, and close resources. If the broker is unreachable, visibility expiry remains the recovery path. Acknowledgement never precedes commit. A broker poll outage keeps the loop alive with bounded delay rather than silently stopping consumption.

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

Coverage includes atomic commit/ack, simultaneous duplicate application IDs delivered under different FIFO groups, distinct deliveries of one operation, direct/queue identity sharing, inbox conflicts, malformed input versus business rejection, pending-reference acceptance, failure at inbox completion rolling back all financial records, retry exhaustion/DLQ, heartbeat and graceful drain, and the actual Nest runtime lifecycle. A localhost fault-injection proxy temporarily returns an unavailable response before forwarding requests to real LocalStack, exercising broker transport recovery without stopping the user's service.

Separate Bun consumer processes are killed at observed PostgreSQL checkpoints before commit and after commit/before acknowledgement. The original SQS message then becomes visible and a replacement consumer receives it from the actual queue. Every final wallet is audited against its ledger; committed inbox timestamps and outbox IDs must remain unchanged on post-commit redelivery.

## Remaining work

Step 6 wagering HTTP endpoints are implemented and tested against both PostgreSQL and SQS identity sharing. Step 7 reviews consumer fleet operation and shutdown hardening. Step 8 adds automatic pending-reference continuation and concurrent outbox publication, including publisher crash recovery; accepted pending references currently remain scheduled until that worker exists. Metrics and the complete operational acceptance run remain later tasks.

For a DLQ redrive, fix the underlying cause and resend using the original valid business key and identities. Do not change a key to bypass an already accepted result, reopen terminal transactions, or edit ledger rows. Conflicting or permanently FAILED operations require investigation rather than blind retries.
