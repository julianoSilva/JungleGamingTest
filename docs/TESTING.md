# Running the tests

Use `bun run test:unit` for fast domain/contract checks. `bun test` runs all discovered tests, but service-dependent suites intentionally skip when their TEST_* environment variables are absent. A unit-only green run is not system acceptance.

For the complete suite, start Docker PostgreSQL and LocalStack, then run:

```powershell
bun run infra:up
$env:TEST_DATABASE_URL = 'postgresql://wagering:wagering@localhost:5432/wagering'
$env:TEST_SQS_ENDPOINT = 'http://localhost:4566'
bun run test:system
```

`test:system` requires both settings, checks service reachability, runs strict TypeScript checking, and runs every test suite. It exits unsuccessfully if settings/services are missing or any check fails. The PostgreSQL account needs permission to create/drop databases. Tests apply migrations in randomly named disposable databases; they do not modify the application's database. SQS tests create/delete uniquely named local FIFO queues and never purge the application's queues. Cleanup kills child processes and closes ORM/SDK resources before dropping fixtures.

## Coverage

| Suite | Main guarantees |
| --- | --- |
| Unit | Exact money, transaction rules, canonical hashes, replay contracts, message validation and retry policies |
| PostgreSQL schema and HTTP | Database-enforced financial invariants, atomic failures, validation, historical lookups, and HTTP behavior |
| Reconciliation | Exact opening/empty/mixed-operation totals, signed and oversized diagnostic differences, read-only discrepancies, validation/storage errors, bounded SQL timeout, and snapshot consistency under concurrent commits |
| Structured logging | Context isolation, redaction, post-commit/replay/rollback semantics, retry/ACK/DLQ distinctions, durable correlation, discrepancy warnings, sanitized bootstrap failures, and financial safety when both log outputs fail |
| Metrics | Post-commit counting, exclusive duplicate layers, durable retry/confirmation semantics, bounded labels, concurrent gauge snapshots, exporter failures/cleanup, publication fencing, and independent real worker counters/reset on restart |
| Combined operational acceptance | Live API/worker reconciliation/logs/metrics/health under contention, broker/database loss and recovery, hard request deadlines, missing queues, discrepancy signals, and simultaneous instrumentation failures |
| Independent financial sequences | Three reproducible seeds, 75 mixed operations each, integer-cent balance/ledger oracle, historical replays, conflicts, event cardinality |
| Three-process concurrency | 50 duplicate requests, competing bets, wallet independence, durable restart and lost-response replay |
| SQS recovery/fleet | Atomic inbox, post-commit acknowledgement, DLQ, visibility races, uncertain confirmations, process death and bounded shutdown |
| Reference hardening | Due scheduling, deadline capping, identity mismatches, competing fresh/delayed reversals, funds recheck, transient/permanent deferred-commit failures, real process death before/after commit |
| Outbox hardening | Uncommitted-event invisibility, active/future claim exclusion, row-lock skipping, broker I/O independent of financial locks, capped durable retries, failed confirmation/retry writes, duplicate-event deduplication and stale success/failure fencing |

Financial sequence seeds are fixed so failures can be reproduced. The oracle uses bigint cents and its own state transitions, without calling production Money/decision helpers. Tests compare outcomes, saved balances, ledger movements and events, rather than only checking successful responses.

Crash tests wait for observable checkpoints. Reference children pause in the ORM's beforeTransactionCommit hook after flushing, or after the committed poll returns. Killing a process while PostgreSQL is blocked inside a query is not a reliable precommit checkpoint: the server may continue and commit after the client has died. Publisher children pause after claim or after broker send. These tests cover abrupt process death; Windows lifecycle tests do not claim to deliver POSIX SIGTERM externally.

Outbox delivery is at least once. One test deliberately changes only transport deduplication metadata to model redelivery beyond FIFO's suppression window. It receives both identical real queue envelopes and demonstrates one persisted downstream effect keyed by eventId. That example verifies the consumer contract; the project does not add a production consumer for its own integration events.

Run targeted suites using `bun run test:integration`, `bun run test:concurrency`, or `bun run test:sqs` with the same environment settings. Targeted crash tests have bounded checkpoints and timeouts. The full suite also retains earlier migration rollback/reapply and three-process acceptance coverage.
