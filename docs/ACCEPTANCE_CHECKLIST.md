# MVP-12 requirements and acceptance audit

MVP-12.1 audit completed on 2026-12-01. Source requirements are [CHALLENGE.md](../CHALLENGE.md); delivery order and authentication scope are controlled by [TASKS.md](../TASKS.md) and the user's decisions. Keycloak remains a separate AUTH phase after MVP-12.

This checklist maps requirements to code and executable evidence. MVP-12.2/MVP-12.3 close GAP-01 through GAP-04; remaining delivery work belongs to MVP-12.4/MVP-12.5. MVP-12 is not yet complete.

## Evidence baseline and status

- Runtime baseline: commit `67e9a57`, including MVP-11.5 fixes and operational tests. Commit `174c913` adds test documentation only.
- Latest full verification: `bun run test:system`, 398 passing tests in 25 files, zero failures/service-dependent skips, strict type checking passed; see [TESTING.md](TESTING.md#latest-verification).
- Tests use real local PostgreSQL/LocalStack and actual Bun subprocesses. Some child entry points are test wrappers around the real modules/runtime, rather than the exact production scripts. Windows IPC close is not external POSIX SIGTERM evidence.
- **Covered** means implementation plus local executable evidence exists in that baseline. **Partial** means a concrete delivery/verification gap remains. **Deferred** means explicitly outside this phase. No new runtime tests were required just to assemble this audit; final evidence must be refreshed after delivery changes.

## Requirement-to-evidence matrix

### Stack, modeling, and financial safeguards

| ID / challenge section | Requirement | Implementation | Existing evidence / status |
| --- | --- | --- | --- |
| R-01 / §4 | Bun 1.x, strict TypeScript, NestJS, PostgreSQL, SQS emulator, Compose, allowed ORM | [package.json](../package.json), [tsconfig.json](../tsconfig.json), [Compose](../compose.yaml), MikroORM persistence adapters | [System runner](../scripts/test-system.ts) and real-service suites; Covered for local execution. Container reproducibility verified through the pinned/frozen [local demo](LOCAL_DEMO.md), closing GAP-03 |
| R-02 / §4 | Versioned reversible migrations; explicit mapping/transaction choices | [Migration pairs](../migrations/0002_financial_models.up.sql), [runner](../scripts/migrate.ts), [entity mappings](../src/shared/infrastructure/persistence/entities.ts) | [Schema tests](../tests/integration/schema.test.ts) cover SQL rollback/reapply and mappings. Real CLI bookkeeping/clean bootstrap verified by the [local demo](LOCAL_DEMO.md), closing GAP-04; architecture explanations remain GAP-05 |
| R-03 / §5, §6.0–6.1 | Exact immutable money, static factories/rehydration, no Nest/ORM types in financial domain | [Money](../src/shared/domain/money.ts), domain classes and [mappers](../src/shared/infrastructure/persistence/mappers.ts) | [Domain tests](../tests/unit/domain.test.ts), schema exact decimal round-trip; Covered |
| R-04 / §6.1 | Decimal strings with two-place output, invalid inputs rejected, currency conflicts tested | Money with decimal.js precision 50; BRL HTTP/request boundaries; string numeric mappings | Domain, [request contract](../tests/unit/wager-contract.test.ts), [wallet HTTP](../tests/integration/wallet-http.test.ts), [wager HTTP](../tests/integration/wager-http.test.ts); Covered |
| R-05 / §5, §6.2 | One wallet per player/currency; nonnegative finite balance; schema safeguards | [Financial migration](../migrations/0002_financial_models.up.sql): uniqueness, numeric bounds, ownership FKs, version/ledger triggers | Schema tests and duplicate creation race; Covered |
| R-06 / §6.2 | Balance and ledger move atomically; version starts at 1 and changes only with balance | [Wallet](../src/modules/wallets/domain/wallet.ts), [wallet store](../src/modules/wallets/infrastructure/postgres-wallet-store.ts), wager store and deferred constraints | Wallet HTTP, [processing](../tests/integration/wager-processing.test.ts), schema, [independent sequences](../tests/integration/financial-sequences.test.ts); Covered |
| R-07 / §6.3 | Explicit statuses, immutable terminal transitions, internal-only OPENING | [WagerTransaction](../src/modules/wagering/domain/wager-transaction.ts), request validation, transaction trigger | Domain/process/request tests, HTTP opening audit, schema terminal-state tests; Covered. FAILED policy is recorded below |
| R-08 / §5, §6.4 | Immutable ledger including update/delete/truncate; arithmetic and at most one movement per wallet/transaction | [WalletLedgerEntry](../src/modules/wallets/domain/wallet-ledger-entry.ts), migration UNIQUE/checks/immutable trigger | Domain/schema tests and financial-sequence ledger comparison; Covered |
| R-09 / §6.4, §7 | LOSS, rejected and pending outcomes create no ledger or balance movement | [ProcessWager](../src/modules/wagering/application/process-wager.ts) decisions and deferred transaction-ledger guard | [Decision tests](../tests/unit/process-wager.test.ts), processing/schema/HTTP tests; Covered |
| R-10 / §5, §6.5, §11 | Transaction, wallet, ledger, inbox when applicable, and outbox share one commit | [PostgreSQL wager store](../src/modules/wagering/infrastructure/postgres-wager-processing-store.ts), wallet store | Processing immediate/deferred failure tests and [SQS recovery](../tests/recovery/sqs-recovery.test.ts) inbox-completion rollback; Covered |

### Business rules, identities, and concurrency

| ID / challenge section | Requirement | Implementation | Existing evidence / status |
| --- | --- | --- | --- |
| R-11 / §7 | BET debit, WIN credit, LOSS no movement, REFUND credit, inverse ROLLBACK | Domain direction/validation and shared ProcessWager decisions | Decision/processing/HTTP tests and three seeded sequences of 75 mixed operations; Covered |
| R-12 / §7 | Reference matches provider/external ID, player, wallet, currency, round and permitted kind | WagerTransaction.validateReference; provider/external lookup; composite FK/deferred reference constraints | Domain/process tests, cross-wallet processing case, [reference hardening](../tests/integration/reference-worker-hardening.test.ts); Covered |
| R-13 / §7 | Full-amount reversal, once per reference and reversal type, distinct insufficient-reversal-funds code | Domain checks, wallet lock, partial unique reversal index | Competing refund tests, seeded sequences, delayed/fresh reversal races and funds recheck; Covered |
| R-14 / §7.1–7.2 | Durable missing/nonterminal references, backoff/limit, expiry rejection/event, stable failure taxonomy | [Reference worker](../src/modules/wagering/infrastructure/reference-retry-worker.ts), [24-hour policy](../src/modules/wagering/application/reference-retry-policy.ts), [processing contract](PROCESSING_CONTRACT.md) | Reference hardening, [recovery workers](../tests/recovery/recovery-workers.test.ts), unit retry/TTL vectors; Covered locally; exact-entry-point composition is GAP-01 |
| R-15 / §5, §7, §9 | Persistent idempotency and provider/external uniqueness; divergent payload conflict | Global key/provider-external constraints, canonical SHA-256 v1, saved JSON result and collision resolver | [Persistent idempotency](../tests/integration/wager-idempotency.test.ts), hash golden vector, HTTP/SQS identity, concurrency cases; Covered |
| R-16 / §7, §9 | Identical replay preserves observed historical result/balance across later activity and restart | Saved-result validator, replay before mutable business conditions, terminal outcomes immutable | Idempotency, fresh-ORM sequence replay, [three-process restart](../tests/concurrency/wager-concurrency.test.ts); Covered |
| R-17 / §5, §8 | Wallet-scoped concurrency, no global financial lock or lost updates | READ COMMITTED, wallet SELECT FOR UPDATE, inbox-before-wallet ordering, fresh EM on bounded SQL retries | Observed row-lock waits, independent-wallet progress, competing 80 BRL bets, concurrency suite; Covered |
| R-18 / §8, §13 | At least three processes/instances and 50 duplicates yielding one debit | Shared PostgreSQL adapter; process/fleet fixtures have independent connections/PIDs | Concurrency suite and [continuous SQS fleet](../tests/recovery/sqs-hardening.test.ts); Covered through real test subprocesses. Exact production entry-point/container composition remains GAP-01 |

### HTTP, messaging, and recovery

| ID / challenge section | Requirement | Implementation | Existing evidence / status |
| --- | --- | --- | --- |
| R-19 / §9 | Funded opening atomic, zero opening empty, duplicate creation conflict | [WalletService](../src/modules/wallets/application/wallet-service.ts), wallet store/controller | Wallet HTTP atomic opening/outbox failure/creation race; Covered |
| R-20 / §9 | Wallet/ledger and both transaction lookups; opaque stable cursor | Wallet controller/store and [transaction reader](../src/modules/wagering/infrastructure/postgres-wager-transaction-reader.ts) | Exact microsecond/tie-breaker pagination, wallet-bound cursor validation and wager HTTP lookups; Covered |
| R-21 / §9 | Mandatory HTTP key, canonical business hash excluding transport metadata, distinct errors/statuses | Request normalizer, [HTTP mapping](../src/shared/interfaces/http-error-status.ts), wager controller | Contract golden vectors, strict headers/body/parser tests, 200/202/422/409/503/error scenarios; Covered |
| R-22 / §9 | Read-only reconciliation reports exact stored/calculated balance, difference and entry count; discrepancy signal | [Reconciliation reader](../src/modules/wallets/infrastructure/postgres-wallet-reconciliation-reader.ts), use case/controller, logger/metrics | [Reconciliation tests](../tests/integration/wallet-reconciliation.test.ts) and [combined operations](../tests/recovery/operational-integration.test.ts); Covered |
| R-23 / §9, §12 | Public liveness independent of dependencies; bounded readiness for PostgreSQL/SQS | [Health module](../src/health/health.module.ts), safe idle pool handling/hard SDK deadlines | Operational database/broker loss, stalls, recovery and missing events queue; Covered |
| R-24 / §10 | HTTP and SQS invoke the same use case; strict envelope and durable consumer/message inbox | [SQS parser](../src/modules/wagering/interfaces/sqs-wager-message.ts), [consumer](../src/modules/wagering/infrastructure/sqs-wager-consumer.ts), ProcessWager/store | [Envelope tests](../tests/unit/sqs-message.test.ts), SQS recovery/cross-transport replay; Covered |
| R-25 / §10 | ACK after commit; business terminal ACK, transient retry, permanent/exhausted DLQ | Consumer, serialized receipt, configured redrive policy in [queue setup](../scripts/setup-queues.ts) | SQS recovery/fleet tests, uncertain ACK/DLQ, retry exhaustion, inbox rollback; Covered locally; actual provisioning/rerun CLI verified by the local demo (GAP-04 closed) |
| R-26 / §10, §13 | Consumer death before/after commit and redelivery produce no duplicate effect | Durable inbox/identity, post-commit ACK and receipt lifecycle | Separate consumer processes killed at observed checkpoints, original queue redelivery and unchanged ledger/outbox; Covered. Exact script checkpoint composition is GAP-01 |
| R-27 / §10 | External SIGTERM drains work or releases visibility within shutdown budget | [src/worker.ts](../src/worker.ts) shutdown hooks, runtime 25-second drain plus cleanup bounds, Compose 40-second grace | Windows Nest close-over-IPC/race tests pass; external Linux container signal evidence is Partial, GAP-02 |
| R-28 / §11 | Publish only committed events; multiple publishers claim safely and another can recover | [OutboxPublisher](../src/modules/wagering/infrastructure/outbox-publisher.ts), SKIP LOCKED claim, expiring token-fenced lease | Recovery workers and [outbox hardening](../tests/recovery/outbox-hardening.test.ts): uncommitted invisibility, concurrent claims, process kills, expired/stale leases; Covered locally; integrated exact-entry-point evidence GAP-01 |
| R-29 / §3, §11 | Stable event ID and duplicate downstream safety after uncertain publication | Persisted envelope, unchanged payload/event ID, token-guarded completion and durable retry | Actual duplicate queue deliveries with broker suppression bypass and test-only durable downstream inbox; Covered for the consumer contract. No production downstream consumer is claimed |
| R-30 / §11 | Four concrete integration events, abstract base, version/type in class, JSON MoneyProps | [IntegrationEvent](../src/shared/domain/integration-event.ts), [event subclasses](../src/modules/wagering/domain/events.ts), shared decisions | Domain/event isolation, processing event cardinality including LOSS, envelope-preserving publication tests; Covered |

### Observability, verification, and delivery

| ID / challenge section | Requirement | Implementation | Existing evidence / status |
| --- | --- | --- | --- |
| R-31 / §12 | JSON logs with known identities, no secrets/raw financial payloads | [Shared logger](../src/shared/infrastructure/observability/logger.ts), safe Nest/ORM hooks and async context | Unit/bootstrap plus [real-service logging](../tests/recovery/structured-logging.test.ts), idle recovery diagnostics; Covered |
| R-32 / §12 | Transaction statuses, duplicates, retries, DLQ, lock conflicts, lag and latency metrics | [Metrics registry](../src/shared/infrastructure/observability/metrics.ts), API/worker exporters, database snapshot gauges | [Metrics tests](../tests/recovery/metrics.test.ts), real worker counter reset, simultaneous observability failure; Covered |
| R-33 / §13 | Real-container integration rather than mocked financial storage/broker | Disposable PostgreSQL/LocalStack fixtures, real SDK/ORM requests with checkpoint fault injection | [Test catalog](TESTING.md#test-catalog), 393-test baseline and independent bigint-cent oracle; Covered within listed limits |
| R-34 / §13 | All eight mandatory concurrency/recovery scenarios and final ledger consistency | Existing concurrency/SQS/reference/publisher suites and reconciliation | Detailed eight-scenario crosswalk below; local coverage exists, final runtime/stop-signal acceptance Partial (GAP-01/GAP-02) |
| R-35 / §4, §14 | Reproducible local setup and delivery demonstration | Compose setup/API/worker services, migration/queue CLIs | Fresh isolated uncached build/demo and default rerun passed with real CLI migration/queue lifecycle, API/worker restart, event delivery, reconciliation and cleanup; [LOCAL_DEMO.md](LOCAL_DEMO.md) closes GAP-03/GAP-04 |
| R-36 / §4, §8, §14 | Accurate README/ARCHITECTURE decisions, trade-offs, limits and commands | [README](../README.md), [ARCHITECTURE](../ARCHITECTURE.md), current processing/recovery/observability docs | Partial: root documents contain stale future-work claims; GAP-05 |
| R-37 / §2 | Authentication may be deferred; explain IdP design and explicit extension boundary; public health/trusted internal queue | User chose local Keycloak after MVP-12; existing HTTP/module boundary, provider/reference domain validation | Deferred integration is permitted. A named ProviderIdentityPort/AuthGuard is only proposed in ARCHITECTURE, not present in code; make the deferral seam explicit without adding authentication behavior (GAP-06) |

## Mandatory §13 scenario crosswalk

| Scenario | Evidence already present | Remaining final-runtime action |
| --- | --- | --- |
| 1. Fifty simultaneous copies, one debit | wager-concurrency and sqs-hardening | GAP-01: repeat through actual API/worker entry points and audit cardinality |
| 2. Two 80.00 bets against 100.00 | Processing/HTTP/concurrency and operational contention tests | GAP-01: final-runtime run, one PROCESSED/one REJECTED/balance 20.00 |
| 3. Independent wallets in parallel | Observed blocked-wallet independence and fleet workloads | GAP-01: retain independent progress evidence in final composition |
| 4. Three or more simultaneous instances | Three-process financial and continuous SQS fleets | GAP-01: record real script/container process identities and participation |
| 5. Worker killed after commit/before ACK | SQS recovery original-message redelivery and replay | GAP-01: external broker-ACK gate around the production worker; no financial mocks |
| 6. Two publishers on one outbox | Recovery workers/outbox races and actual runtime worker processes | GAP-01: explicitly observe two final-runtime publishers, confirmed events and stable IDs |
| 7. REFUND/ROLLBACK before reference | Durable reference continuation, deadline and race suites | GAP-01: end-to-end reference arrival/expiry and resulting published events |
| 8. Restart with final consistency | Fresh ORM, full process restart, crash recovery and worker gauge reset | GAP-01/GAP-02: final entry-point/container restart and reconciliation/one-effect audit |

## Required delivery gaps and closure criteria

These are actionable remaining tasks, not reasons to rewrite already-covered financial logic. Every required partial row above is assigned here. Do not mark a gap closed from code inspection or a unit-only green run.

| Gap | Owner | Concrete action and passing evidence |
| --- | --- | --- |
| GAP-01 — Exact entry-point and integrated multi-instance acceptance — CLOSED | MVP-12.2 | Ten Docker scenarios passed; see [runtime evidence](RUNTIME_ACCEPTANCE.md). Closure criteria retained: Add/reuse an isolated harness that launches the actual src/main.ts and src/worker.ts or their built containers. Exercise the eight-scenario crosswalk with at least three concurrent processes and two publishers. Gate ACK externally, observe committed state before killing/replacing a worker, inspect received event IDs/envelopes, and finish with reconciliation plus exact ledger/inbox/outbox cardinality. Test wrappers remain useful component evidence but do not replace this composition check |
| GAP-02 — Actual container stop signals — CLOSED | MVP-12.2 | Actual Docker SIGTERM passed for idle/in-flight workers; see [runtime evidence](RUNTIME_ACCEPTANCE.md). Closure criteria retained: Exercise external SIGTERM/container stop against idle and in-flight production workers. Verify graceful completion or visibility release, bounded stop within the configured grace, exporter/listener cleanup, expired-lease recovery and no later stale receipt action; replacement worker applies/replays once. Do not label Windows IPC app.close tests as POSIX signal delivery |
| GAP-03 — Reproducible container dependency/runtime setup — CLOSED | MVP-12.3 | Bun 1.4.5 aligned in packageManager/Docker; both Bun stages and infrastructure images pinned by digest; committed bun.lock installed with --frozen-lockfile. Host frozen install and uncached Docker build/demo passed; host/container lockfile hashes match. See [local demonstration evidence](LOCAL_DEMO.md) |
| GAP-04 — Fresh isolated setup, actual CLI lifecycle and repeatable demo — CLOSED | MVP-12.3 | Both demo modes passed in fresh, disposable Compose projects with random localhost ports. Actual migration runner verifies up/repeated up/latest down/up and metadata; actual queue CLI rerun preserves URLs/attributes. Wallet/wager/replay, pending reference recovery after API/worker restart, committed broker events and final reconciliation pass. LocalStack reset/persistence limits and cleanup documented in [LOCAL_DEMO.md](LOCAL_DEMO.md) |
| GAP-05 — Final architecture/readme/runbook accuracy | MVP-12.4 | Update existing ARCHITECTURE.md rather than treating it as missing. Remove claims that workers, reconciliation or metrics are unimplemented; explain flat Money mappings, READ COMMITTED/wallet/inbox locks, retries/leases, snapshots and limits. README must reflect actual publication, queue triplets and frozen installs, list final demo/full-test commands, and describe environment/DLQ/restart procedures. Exercise every advertised setup/demo command |
| GAP-06 — Explicit deferred-auth seam | MVP-12.4 | CHALLENGE §2 expects an explicit code extension point if IdP work is deferred. Identify/mark the existing HTTP/module boundary in code and document the intended ProviderIdentityPort/guard integration; any placeholder must be behavior-neutral. Do not introduce Keycloak, permission enforcement or credential handling before AUTH-01. Verify health remains public and trusted queue/domain identity validation is unchanged |
| GAP-07 — Final revision sign-off | MVP-12.5 | After the above changes, rerun strict type checking/full fail-closed system tests, Compose validation/build/start, entry-point/signal acceptance and the documented demo. Record commit, actual Bun/PostgreSQL/LocalStack/Docker versions, commands/results/limits, final restart consistency and evidence links; close each gap and mark MVP-12 complete only then |

References to GAP-01/GAP-02 now have full-runtime closure evidence in [RUNTIME_ACCEPTANCE.md](RUNTIME_ACCEPTANCE.md); GAP-03/GAP-04 have reproducible build/demo evidence in [LOCAL_DEMO.md](LOCAL_DEMO.md). The baseline component suites remain applicable. The latest regression run passed 398 tests across 25 files, with strict type checking and no failures/skips.

## Interpretation and known limits to retain in delivery docs

- BRL-only HTTP/request input is an allowed scope reduction; Money remains currency-aware and mismatch tests exist. Amounts are exact decimal strings, never floating-point financial calculations.
- Reversal uniqueness is per reference and reversal type: one REFUND and one ROLLBACK may target the same BET. Game ID participates in hashing but is not an additional reference constraint. WIN/LOSS can optionally reference a BET; partial reversals and rollback-of-rollback are excluded.
- Reference expiry is an absolute 24 hours after acceptance; missing-reference checks persist exponential retry schedules capped at five minutes. Infrastructure failures do not consume durable attempts or extend expiry.
- FAILED exists in domain/schema/read/replay contracts. Production does not invent a durable FAILED outcome from an uncertain store error or exhausted transient retry budget. Document the reserved proven-permanent-failure policy; existing FAILED replay tests are fixture-seeded, not evidence of an automatic failure recorder.
- Database/ledger safeguards and saved identities, not FIFO ordering or process memory, provide financial correctness. Migration advisory locking is schema-maintenance coordination, not a global wallet lock.
- Outbox delivery is at least once. Event IDs remain stable across retries/crashes; consumers need durable deduplication. Concurrent publishers do not promise financial commit order. Lease expiry recovers interruption; no permanent outbox retry limit discards accepted events.
- Numeric database aggregates/ledger scans prioritize a transparent correctness baseline. No throughput/large-ledger fairness guarantee or benchmark has been claimed. Process-local metrics are best effort and reset; durable gauges are global and must not be summed across equivalent targets.
- LocalStack is the local broker emulator; local fixtures do not establish cloud IAM, broker replacement durability, production credential security, or a deployed production topology. The SQS channel remains trusted as scoped by the challenge/user; domain provider/reference validation is still enforced.

## Optional scope — not MVP blockers

Load testing with a documented test:load command/throughput/p50/p95/p99/error/lag experiment, OpenTelemetry, dashboards/monitoring stack, and double-entry bookkeeping are optional enhancements in the challenge. They are not prerequisites for closing the required gaps above. No optional feature is silently added to the execution order.

## Audit completion

- [x] Source requirements reviewed through §14, including non-negotiable restrictions and required scenarios.
- [x] Current implementation and all 24 test-file roles mapped; latest 393-test verification retained as the baseline.
- [x] Remaining required partial items have explicit owners, concrete tests/delivery actions and closure criteria.
- [x] Accepted interpretations, deferred authentication and optional enhancements are separated from required work.
- [ ] GAP-01 through GAP-07 closed with final-revision evidence — GAP-01 through GAP-04 are closed; execution continues in MVP-12.4/MVP-12.5.

MVP-12.1 is complete when this audit exists and the remaining work is assigned. That is distinct from completing MVP-12 itself. MVP-12.2 subsequently closed GAP-01/GAP-02; MVP-12.3 closed GAP-03/GAP-04 with passing uncached/default demos. Next: MVP-12.4.
