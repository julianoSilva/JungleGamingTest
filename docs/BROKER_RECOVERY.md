# Failure policy and controlled local broker recovery

## Accepted failure policy

`FAILED` remains reserved for an explicitly proven permanent failure of an accepted transaction. There is currently no production classifier/recorder for that outcome. A generic exception, storage outage, retry exhaustion or uncertain commit is insufficient evidence to create a terminal financial record. Business denials remain `REJECTED`; missing references remain database-owned `PENDING_REFERENCE` until resolution or expiry.

SQL failures roll back the atomic financial bundle. HTTP returns the existing sanitized storage error (500 for an unclassified failure, 503 for recognized transient exhaustion); that HTTP error is not a persisted `FAILED` transaction. SQS retries and eventually dead-letters failed deliveries according to its bounded policy. DLQ placement does not assert that a financial transaction permanently failed. An uncertain result must be retried with the original identity so the committed result, if present, can be replayed safely.

A future automatic `FAILED` writer requires a separately agreed, narrow permanent-error classification and an atomic recording/replay contract. It must never overwrite an already committed outcome. This decision adds no financial mutation endpoint.

## Recovery boundary

The local emulator is ephemeral across broker replacement. A PostgreSQL outbox publication flag proves a prior broker confirmation, not survival of a subsequently destroyed broker. This project uses a controlled local replay command instead of adding a paid persistence dependency. See LocalStack's [persistence documentation](https://docs.localstack.cloud/aws/developer-tools/snapshots/persistence/) for its separate snapshot facility; this project does not enable or claim to validate it.

The retained published outbox is the recovery source. The command reads a consistent, read-only database snapshot, validates all selected envelopes before sending, and sends their original payloads, event IDs and wallet FIFO group IDs. It scans in outbox occurrence-time/ID order. It never changes balances, ledger, transaction, inbox, publication flags, leases or retry deadlines. Pending outbox rows remain for the normal publisher. Recovery is at least once: consumers must durably deduplicate `eventId` and handle historical wallet versions. Replay does not recreate original broker sequence numbers or guarantee a total historical delivery order.

This is **outbound event reconstruction**, not full broker persistence. Unaccepted input messages and unarchived DLQ deliveries cannot be reconstructed from the outbox. Producers must retain and retry lost submissions using their original application/idempotency identities. Archive DLQ records externally if they must survive broker loss. Retain the published outbox and downstream deduplication records for the required recovery horizon; deleting them removes this guarantee.

## Operator procedure

1. Stop external producers, API writes, all workers/publishers and downstream consumers. `bun run app:stop` stops the development API and worker; also stop any independently launched instances. Preserve PostgreSQL and consumer databases. Queue-depth checks are approximate and cannot prove quiescence.
2. Diagnose broker loss and provision the three named FIFO queues in the replacement local broker with `bun scripts/setup-queues.ts`. Use the normal local `.env` configuration. Do not start `app:up` yet. The recovery command does not recreate, purge or delete queues and never replaces a broker itself.
3. Preview with `bun run broker:recover`. Review published-event count, pending-event count and queue depths. Preview sends nothing. The tool accepts only explicit local endpoints and the development/generated test database names, uses local test credentials, and refuses arbitrary cloud/remote targets.
4. Run `bun run broker:recover --apply`. Apply refuses queued/in-flight/delayed intake or DLQ messages, active unpublished leases, and a nonempty events destination. Wait for an old crashed publisher lease to expire. Investigate unexpected messages rather than purging them to pass the checks.
5. On interruption, examine the reported confirmed send count and optional uncertain event ID. A timed-out send may already have been accepted. After checking the destination and keeping all services quiesced, use `bun run broker:recover --apply --resume` to replay the retained selection again. Resume allows a populated **events** queue; other guards still apply. It intentionally may duplicate deliveries. Native FIFO deduplication can suppress same-broker sends within its window, so confirmed responses are not a count of newly delivered messages.
6. Resume downstream consumers, then normal workers/application with `bun run app:up`, then producers. Monitor publication backlog and reconcile wallets. Pending outbox work continues normally. Re-submit lost intake from the producer's durable source, keeping its original identities.

Never pair a surviving financial database with a silently emptied event stream and describe it as recovered. Keep the scope and counts from the command's JSON report. No live AWS IAM or managed-SQS disaster recovery claim follows from this local tool.

## Repeatable verification

`bun run test:broker:recovery` creates a generated isolated PostgreSQL/LocalStack project, publishes events, preserves a durable consumer deduplication table, leaves pending publications plus unarchived intake/DLQ messages, forcibly replaces only that test broker, and verifies reconstruction. Four published envelopes are replayed unchanged, two pending events publish normally, and six unique consumer effects remain despite replay of already consumed events. Source wallet/transaction/outbox snapshots are identical immediately before and after recovery. All test infrastructure is cleaned up; development services are untouched.

`bun run test:system` also runs this acceptance stage. Component tests cover preview, target restrictions, envelope validation, populated destination refusal, intake refusal, active leases and explicit resume. Raw generated reports are under `.broker-recovery/`; retained delivery evidence is under `docs/evidence/2026-12-02/`.
