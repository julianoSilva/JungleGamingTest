# Recovery workers

`bun run dev:worker` runs three independent polling loops: SQS intake, pending-reference continuation, and outbox publication. All share one runtime and its bounded shutdown. Idle background polls wait 250ms; infrastructure failures are logged and retried after one second. No additional migration or scheduler service is needed.

## Pending references

The database owns the schedule. A worker selects due PENDING_REFERENCE transactions, skips locked wallets, then locks the transaction under the same wallet-first order used by normal processing. Another worker rechecks the status and due time after obtaining those locks. One transaction commits the original transaction's new status/result, retry schedule, wallet movement, ledger, and events.

Continuation uses the existing ProcessWager decisions and preserves the original transaction ID, provider identity, idempotency key, request hash, creation time, and absolute 24-hour deadline. A still-missing reference increments the durable check count, doubles delay from one second up to five minutes, and retains the original pending balance snapshot. It does not emit another pending event. Terminal resolution emits the normal processed/rejected events; an identical request then replays the updated saved result. An expired deadline takes precedence over a newly available reference.

An infrastructure failure rolls back the entire check, including attempts and schedule. Process death releases SQL locks and leaves the durable row eligible for another worker. No financial transaction remains open during broker I/O.

## Outbox publication

Publishers claim one committed, due event with UPDATE plus FOR UPDATE SKIP LOCKED. The claim stores a unique token and a 60-second lease, then commits before sending. The FIFO group is the wallet aggregate ID and the deduplication ID is the stable event ID. The stored envelope is sent unchanged.

Only broker confirmation permits published_at to be set. Both completion and retry updates require the original lease token, so a stale publisher cannot overwrite a replacement claim. Failures increment attempts, persist exponential backoff from one second to five minutes, and clear the lease; there is no terminal retry limit. If recording failure also fails, the claim becomes available after lease expiry.

Death before send or after send/before recording confirmation leaves an expiring claim. A replacement publisher reuses the same event ID. Delivery is at least once: FIFO's deduplication interval does not replace a durable downstream inbox keyed by eventId. Consumers must tolerate duplicate and out-of-order events; concurrent claims do not promise financial commit order. WalletBalanceChanged includes walletVersion for ordering/reconciliation.

Shutdown stops new polls, drains current work within the runtime's 25-second bound, and closes transports/database with the existing cleanup bounds. An interrupted reference SQL transaction rolls back; an interrupted publisher claim recovers by lease expiry.

## Verification

Run `bun run test:sqs` with TEST_DATABASE_URL pointing at local PostgreSQL and TEST_SQS_ENDPOINT at local LocalStack. Fixtures create disposable databases and FIFO queues. Recovery worker tests cover competing reference workers, out-of-order references, terminal rejection/expiry, busy-wallet progress, retry snapshot/deadline preservation, atomic rollback on event insertion failure, concurrent outbox claims, durable broker backoff, stale-token fencing, and separate publisher process kills at committed-claim and confirmed-send checkpoints. Existing consumer/fleet tests remain part of the full suite.
