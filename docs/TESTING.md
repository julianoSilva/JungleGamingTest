# Test guide

This is the main reference for running, locating, and reviewing tests. Start with the command table, use the file catalog to find a scenario, and use the failure guide when a check fails. Detailed operational evidence is in [OPERATIONAL_ACCEPTANCE.md](OPERATIONAL_ACCEPTANCE.md).

## Quick command reference

Run commands from the repository root after `bun install --frozen-lockfile` using Bun 1.4.5.

| Command | What runs | Required services/settings |
| --- | --- | --- |
| `bun run test:system` | Automatic isolated container TypeScript/component tests, real-Keycloak multi-instance runtime and focused security acceptance | Bun + Docker/Linux containers; no TEST_* settings or manual services |
| `bun run test:runtime` | Eleven real-Keycloak production-entry-point container acceptance scenarios; three APIs and three workers | Docker Desktop/Linux containers; no TEST_* settings; isolated services created and removed automatically |
| `bun run test:development` | Three retained wallets with mixed operations, competing bets, replay/conflict/rejection and queued reference recovery | Existing development API/worker, PostgreSQL, Keycloak and SQS; deliberately retains data; see [inspection guide](DEVELOPMENT_SCENARIO.md) |
| `bun run test:broker:recovery` | Actual disposable broker replacement, preview CLI, original-envelope replay, pending continuation and durable downstream deduplication | Bun + Docker/Linux containers; automatic isolated PostgreSQL/LocalStack; see [recovery procedure](BROKER_RECOVERY.md) |
| `bun run test:auth:infra` | Fresh Keycloak/PostgreSQL setup, restricted database login, host/container issuer, setup rerun and restart/recreation persistence | Docker/Linux containers; isolated fresh services; see [KEYCLOAK_LOCAL.md](KEYCLOAK_LOCAL.md) |
| `bun run test:auth:realm` | Fresh realm/client provisioning; signed provider/monitor/operator claims; hosted S256 login; denied flows; configuration drift/secret/password updates; restart persistence | Docker/Linux containers; fresh isolated services; see [KEYCLOAK_REALM.md](KEYCLOAK_REALM.md) |
| `bun run test:auth:http` | Actual AppModule with real Keycloak expiry, issuer/audience mismatch, permissions/isolation, complete stored-state denial checks, signing-key rotation/retirement, outage and restart | Docker/Linux containers; fresh isolated Keycloak/PostgreSQL; see [SECURITY_ACCEPTANCE.md](SECURITY_ACCEPTANCE.md) |
| `bun run test:auth:sqs` | Queue policy decision matrix, strict envelopes, repeatable policy provisioning and PostgreSQL/SQS recovery after initiating-token expiry | PostgreSQL + LocalStack; both TEST_* settings; see [SQS_TRUST.md](SQS_TRUST.md); no live AWS IAM enforcement claim |
| `bun run test:stress` | Quick stress profile; full profile adds all 39 scenarios | Docker/Linux containers; isolated services; see [STRESS_TESTING.md](STRESS_TESTING.md) |
| `bun run test:load` | Timed mixed HTTP/SQS load with faults, oracle checks and resource/metric reports | Docker/Linux containers; default ten-minute workload; independent of test:system |
| `bun run demo` | Fresh real-Keycloak setup/token/grant CLIs, hosted PKCE, operator/provider isolation, migration/queue lifecycle and financial/identity restart recovery | Docker Desktop/Linux containers; no TEST_* settings; fresh services removed afterward; see [LOCAL_DEMO.md](LOCAL_DEMO.md) |
| `bun run test:unit` | Domain, use-case decisions, transport contracts, diagnostic formatting, logging/metrics primitives, command guards | No external services |
| `bun run test:integration` | Schema, HTTP, atomic processing, idempotency, financial sequences, reference/reconciliation hardening | PostgreSQL; TEST_DATABASE_URL |
| `bun run test:concurrency` | Real three-process financial concurrency and restart scenarios | PostgreSQL; TEST_DATABASE_URL |
| `bun run test:sqs` | All recovery/worker/operational suites, including publishers, logs and metrics | PostgreSQL + LocalStack; both TEST_* settings |
| `bun run typecheck` | Strict TypeScript checking only | Installed dependencies |

The historical test:sqs name covers the entire tests/recovery directory, not just input-queue parsing. Test files use the `.test.ts` suffix; fixture/helper files are support code, not standalone suites. Runtime acceptance is documented in [RUNTIME_ACCEPTANCE.md](RUNTIME_ACCEPTANCE.md) and is required by test:system. Host component tests remain available as test:components.

## Latest container verification

The final committed-revision check on `1177d76` passed `test:system` (523 tests, zero failures/skips, TypeScript, 11 runtime scenarios, 20 Keycloak checks and broker recovery) and the fresh `demo`, including migration 0005 up/down/up and final 85.00 BRL reconciliation. Development migrations/scale CHECKs, wallet-ledger consistency and five healthy services were inspected without financial writes; retained data remained unchanged. No implementation changes were needed. See [final evidence](evidence/2026-12-02/final-checkup.json) and [the current section 14 assessment](CHALLENGE_EVALUATION.md).

The monetary-scale follow-up passed the complete `bun run test:system` command: strict TypeScript, 523 tests in 36 files (zero failures), 11 production runtime scenarios, 20 real-Keycloak checks and broker-replacement recovery. The focused schema/reconciliation/diagnostics group also passed 71 tests. Migration 0005 was applied to development with unchanged exact monetary snapshots and confirmed excess-scale rejection. See [results, compatibility corrections and hashes](evidence/2026-12-02/money-scale.json).

The [section 14 evaluation](CHALLENGE_EVALUATION.md) reran the entire `bun run test:system` command on committed revision `3d90f5b`: exit 0, strict TypeScript, 518 tests in 36 files, 11 production runtime scenarios, 20 real-Keycloak checks and actual broker-replacement recovery all passed, with generated resources cleaned up. This is the new complete aggregate verification after the separately corrected point 4 stage below. See [retained results and hashes](evidence/2026-12-02/challenge-evaluation.json).

The point 4 recovery follow-up passed 517 component tests in 36 files, 11 runtime scenarios and 20 real-Keycloak checks. The final recovery stage initially failed on a test-only inbox snapshot column name; its corrected separate rerun passed actual broker replacement, four published replays, two pending publications and six unique consumer effects. The final focused recovery/command tests passed 15/15, including uncertain confirmation/resume and validation beyond a 100-row batch. See [retained evidence](evidence/2026-12-02/broker-recovery.json). The aggregate command was not repeated after the last-stage harness fix; the earlier component image predates the final server-cursor/fault-test refinements, which the focused run verifies.

On 2026-12-02, the working tree on `948dda5` passed `bun run test:system` without manual test settings: strict TypeScript and **503 tests in 34 files inside a Linux container** (129.85 seconds), **11 real-Keycloak multi-instance runtime scenarios**, and **20 focused Keycloak checks**. The isolated resources were cleaned up. Initial command-preflight tests were retargeted to `test:components` after extracting that entry point; the final run retains those safeguards and adds rejection of external system-test targets.

All **32 quick stress scenarios** passed with real tokens at operations=100/concurrency=4. The load command passed authentication prechecks plus ST-36 at duration=8/concurrency=2. These bounded runs do not replace the deferred full-scale capacity result. `app:up` started healthy persistent API/worker containers, preserved existing infrastructure container IDs, and passed real-token smoke checks. [Evidence](evidence/2026-12-02/container-auth-tests.json), [commands and boundaries](CONTAINER_TESTING.md).

## Historical AUTH-07 verification

| Item | Observed result |
| --- | --- |
| Date | 2026-12-02 |
| Code revision | AUTH-07 working tree on `f4321ef`; original MVP acceptance remains in [MVP_SIGNOFF.md](MVP_SIGNOFF.md) |
| Command | `bun run test:system` with both local TEST_* settings |
| Runtime | Bun 1.4.5 on Windows x64; real local PostgreSQL/LocalStack and fresh isolated Keycloak/PostgreSQL |
| Type checking | Passed |
| Tests | 502 passed, 0 failed, no service-dependent skips; 34 test files |
| Duration | 130.89 seconds for discovered tests, excluding preflight/type checking and the real-Keycloak stage |
| Required real-Keycloak stage | 20/20 passed in the same successful system command; includes expiry, permissions/isolation, real rotation/retirement, outage and restart; [AUTH-07 evidence](evidence/2026-12-02/auth07-security-acceptance.json) |
| Prior operational checks | AUTH-06 evidence retains focused SQS 56/56, runtime 10/10 and quick ST-01/06/34; not rerun for this test-only AUTH-07 change. Live AWS IAM is deferred by user request; full-default ST-36 remains open in [outbox findings](OUTBOX_OPTIMIZATION.md) |

This is a recorded run, not a permanently fixed test-count requirement. Additions change the baseline; concurrent polling can change assertion totals and execution time without changing the number of test cases.

AUTH-08 additionally passed strict TypeScript and both `bun run demo` and `bun run demo --no-cache`, with 11 checked steps each in fresh isolated real-Keycloak projects. These demonstrate the actual setup/token/grant CLIs, permissions/isolation, identity recreation, accepted-work recovery and final reconciliation. [Demo evidence](evidence/2026-12-02/auth08-local-demonstration.json) retains the corrected initial fixed-deadline finding. The full-system result above is the AUTH-07 baseline, not a new AUTH-08 system-suite run.

## Complete verification

Use `bun run test:unit` for fast domain/contract checks. `bun test` runs all discovered tests, but service-dependent suites intentionally skip when their TEST_* environment variables are absent. A unit-only green run is not system acceptance.

Run `bun run test:system`. It builds the test image and provisions disposable services automatically; the development database, realm and broker are not used. All container component, real-Keycloak runtime and focused security stages must pass. See [container testing](CONTAINER_TESTING.md) for process/network boundaries and evidence paths.

For advanced host-only components, set local TEST_DATABASE_URL and TEST_SQS_ENDPOINT as before and run `bun run test:components`. Direct integration/concurrency/recovery commands retain their TEST_* requirements. Plain `bun test` permits service-dependent skips; it is not full acceptance.

The full run includes intentional row-lock waits, real query/request deadlines, queue visibility expiry and child-process restarts. Allow several minutes; this is a correctness suite, not a speed benchmark. Do not increase every timeout or remove failure injection merely to make a failing test green.

## Run a specific check

```powershell
# One file, retaining the TEST_* settings from the complete-verification example.
bun test tests/integration/wallet-reconciliation.test.ts

# One named scenario; a filtered run is not full-system acceptance.
bun test tests/recovery/operational-integration.test.ts --test-name-pattern 'dropping idle database'

# A related group after changing transaction behavior.
bun test tests/unit/process-wager.test.ts tests/integration/wager-processing.test.ts tests/integration/wager-idempotency.test.ts
```

Test names describe the trigger and expected result. Parameterized `test.each` cases and generated loops expand at runtime, so counting source `test(...)` declarations does not give the executed test count. Preserve the exit code and the final pass/fail/skip summary when recording a run.

To save an inspectable full report without hiding failure from a shell or CI caller:

```powershell
New-Item -ItemType Directory -Force logs | Out-Null
bun run test:system *> logs/test-system-results.log
$testExitCode = $LASTEXITCODE
Get-Content logs/test-system-results.log -Tail 20
if ($testExitCode -ne 0) { throw "System verification failed; inspect logs/test-system-results.log" }
```

Logs are ignored by Git. A valid complete run has successful preflight/type checking and no failing or skipped service-dependent suites. Expected error/retry JSON records from injected faults can appear in a passing run; the assertions and final exit code determine the result.

## Test catalog

Each row links to the actual executable test file. Use this catalog to locate checks; assertion details and scenario names in the file are authoritative.

### Unit: no external services

| File | What to check |
| --- | --- |
| [domain.test.ts](../tests/unit/domain.test.ts) | Decimal money arithmetic/input limits, wallet/ledger invariants, transaction/reference transitions, inbox/outbox state, event isolation |
| [process-wager.test.ts](../tests/unit/process-wager.test.ts) | BET/WIN/LOSS/REFUND/ROLLBACK decisions, reversal direction/funds/overflow, missing/invalid references, rejection versus infrastructure errors, detached aggregates |
| [wager-contract.test.ts](../tests/unit/wager-contract.test.ts) | Canonical hash golden vector, normalized-equivalent requests, identity/key validation, saved-result/HTTP mapping and absolute reference TTL/backoff |
| [sqs-message.test.ts](../tests/unit/sqs-message.test.ts) | Strict envelope parsing, application message identity, canonical inbox hash and exclusion of transport metadata |
| [sqs-trust.test.ts](../tests/unit/sqs-trust.test.ts) | Exact IAM identities/resources, producer/consumer isolation, explicit denials, TLS, DLQ source, safe configuration and local-only provisioning exception; decision model rather than live AWS enforcement |
| [reconcile-wallet.test.ts](../tests/unit/reconcile-wallet.test.ts) | Missing wallet, signed/out-of-range diagnostic amounts, malformed snapshots and safe entry-count conversion |
| [structured-logging.test.ts](../tests/unit/structured-logging.test.ts) | JSON field allowlist, redaction, bounded strings, concurrent async context, sink failures, safe error classification and actual bootstrap sanitation |
| [metrics.test.ts](../tests/unit/metrics.test.ts) | Prometheus names/labels/buckets, rejected identifier labels, failed observation safety, process reset and clock-skew clamping |
| [system-test-command.test.ts](../tests/unit/system-test-command.test.ts) | System command rejects missing/malformed settings and remote broker endpoints before starting verification |
| [runtime-project.test.ts](../tests/unit/runtime-project.test.ts) | Acceptance/demo/stress project names, scoped cleanup and refusal to clean another project's resources |
| [stress-command.test.ts](../tests/unit/stress-command.test.ts) | Profiles/scenario selection and invalid arguments, bounded scheduler failure drain, latency percentiles and bounded sampling |
| [keycloak-provisioning-boundary.test.ts](../tests/unit/keycloak-provisioning-boundary.test.ts) | Local-only administrator targets, exact loopback callbacks and state rejection before code exchange |
| [jwt-authenticator.test.ts](../tests/unit/jwt-authenticator.test.ts) | Signature/issuer/audience/time/caller rejection, frozen principal, fixed JWKS source, cache outage/expiry, overlapping key rotation and unsafe configuration |
| [provider-wallet-access-command.test.ts](../tests/unit/provider-wallet-access-command.test.ts) | Grant administration rejects remote/alternate databases, URL query overrides, invalid actions and unconfigured/internal providers before connection |

Decision-store fakes in unit tests inspect business decisions; they do not claim PostgreSQL locking, persistence, commit, or broker correctness.

### Integration: real PostgreSQL

| File | What to check |
| --- | --- |
| [schema.test.ts](../tests/integration/schema.test.ts) | Exact storage, wallet uniqueness/versioning, immutable ledger/terminal outcomes, deferred financial/reference constraints, inbox identity, mappings and migration rollback/reapply |
| [authentication.test.ts](../tests/integration/authentication.test.ts) | Default guard on every business/metrics route; public health without JWKS; valid cached access, duplicate/malformed credentials, correlation/challenge responses and no-effect anonymous denial |
| [authorization.test.ts](../tests/integration/authorization.test.ts) | Missing-policy default denial, permission/caller checks, no implicit grants, idempotent grant/revoke, shared-wallet transaction isolation, revoked replay, non-disclosing UUIDs, inaccessible saved-wallet conflicts, deterministic post-lock/unique-collision races, storage outage and grant migration roundtrip |
| [outbox-claim-plan.test.ts](../tests/integration/outbox-claim-plan.test.ts) | Actual claim EXPLAIN ANALYZE on 100000 pending events, ordered index use without sort/full scan, migration rollback/reapply and rolled-back claim writes; no machine-dependent timing threshold |
| [wallet-http.test.ts](../tests/integration/wallet-http.test.ts) | Funded/zero opening, duplicate creation races, validation, lookup, exact timestamp/cursor pagination, atomic creation failure and sanitized errors |
| [wager-http.test.ts](../tests/integration/wager-http.test.ts) | Submission and both lookup routes, all operation kinds, response/status contracts, headers/parser validation, conflict/replay/concurrency behavior and safe storage failures |
| [wager-processing.test.ts](../tests/integration/wager-processing.test.ts) | Atomic transaction/wallet/ledger/outbox processing, competing balances/reversals, independent wallets, bounded locks, immediate/deferred fault rollback and SQL retry |
| [wager-idempotency.test.ts](../tests/integration/wager-idempotency.test.ts) | Historical replay after later activity/reinitialization, equivalent normalization, changed-field conflicts, external-ID precedence, saved pending/rejected/FAILED outcomes and cross-wallet uniqueness races |
| [financial-sequences.test.ts](../tests/integration/financial-sequences.test.ts) | Three fixed seeds with 75 mixed operations each, independent bigint-cent oracle, complete ledger comparison, event counts, conflicts and all historical replays after a fresh ORM restart |
| [reference-worker-hardening.test.ts](../tests/integration/reference-worker-hardening.test.ts) | Due/deadline behavior, late identity/amount mismatches, LOSS, competing fresh/delayed reversals, current-funds recheck, deferred commit failures and process death before/after commit |
| [wallet-reconciliation.test.ts](../tests/integration/wallet-reconciliation.test.ts) | Exact opening/empty/mixed totals, signed discrepancies, read-only corruption reports, oversized diagnostics, HTTP validation, precommit visibility, concurrent snapshots and real statement timeout |

### Concurrency: real processes and PostgreSQL

| File | What to check |
| --- | --- |
| [wager-concurrency.test.ts](../tests/concurrency/wager-concurrency.test.ts) | Three independent Bun/database processes, 50 identical bets causing one debit, competing funds, wallet independence, divergent payloads, full restart and death after commit/before response |

See the [concurrency protocol and scenario details](../tests/concurrency/README.md) for IPC barriers, observed database locks and final ledger audits.

### Recovery and operations: real PostgreSQL and LocalStack

| File | What to check |
| --- | --- |
| [sqs-recovery.test.ts](../tests/recovery/sqs-recovery.test.ts) | Atomic inbox/finance, duplicate/conflicting deliveries, HTTP/SQS identity, retry/DLQ, heartbeat/drain, runtime loops, transport outage and consumer death before/after commit |
| [sqs-trust-setup.test.ts](../tests/recovery/sqs-trust-setup.test.ts) | Fresh/repeated setup, reviewed policy installation, SQS-managed encryption and exact-source DLQ attributes on disposable LocalStack queues; IAM enforcement requires AWS verification |
| [sqs-hardening.test.ts](../tests/recovery/sqs-hardening.test.ts) | Continuous three-process fleet, competing wagers, forced/graceful shutdown, stale receipt actions, heartbeat/ACK/release races, lost ACK/DLQ confirmation and overlapping polls |
| [recovery-workers.test.ts](../tests/recovery/recovery-workers.test.ts) | Reference continuation/replay/expiry/schedule preservation, competing workers, atomic failure rollback, concurrent event publication, broker backoff and publisher crash checkpoints |
| [outbox-hardening.test.ts](../tests/recovery/outbox-hardening.test.ts) | Future/active claims, uncommitted-event invisibility, lock skipping, broker I/O without SQL locks, persistent backoff, failed confirmation/retry writes, duplicate downstream effects and lease fencing |
| [structured-logging.test.ts](../tests/recovery/structured-logging.test.ts) | HTTP context/replay, precommit/deferred-failure logs, opening correlation, SQL retry, uncertain ACK, malformed DLQ input, reference/event continuity, discrepancies and failed log outputs |
| [metrics.test.ts](../tests/recovery/metrics.test.ts) | Committed versus replay/rollback counts, exclusive duplicate layers, reference schedules, leased/delayed backlog, send/SQL confirmation distinctions, DLQ uncertainty, publication fencing, scrape snapshots/failures and actual worker reset |
| [operational-integration.test.ts](../tests/recovery/operational-integration.test.ts) | Nine combined scenarios: contention, broker recovery, API/worker database loss, readiness/shared-client deadlines, discrepancies, missing queues and simultaneous observability failures |

The [operational acceptance record](OPERATIONAL_ACCEPTANCE.md) explains the runtime failures these tests found, their fixes, and the diagnosis runbook.

## Choosing checks after a change

| Changed area | Start with | Broader verification |
| --- | --- | --- |
| Money or transaction rules | Unit domain/process-wager/contract files | Integration financial sequences and atomic processing, then system suite |
| SQL schema, locks, or idempotency | Schema, processing and idempotency integration files | Three-process concurrency and system suite |
| HTTP routes/validation | Wallet/wager HTTP and reconciliation files | Cross-transport recovery and system suite |
| Reference worker or outbox publisher | Reference hardening, recovery workers and outbox hardening | Metrics/logging and system suite |
| SQS receipts, retries or shutdown | SQS recovery and hardening files | Operational integration and system suite |
| Logging, metrics, pools, timeouts or bootstrap | Unit logging/metrics plus recovery logging/metrics/operational files | Complete system suite |

## Failure guide

| Symptom | What to inspect first |
| --- | --- |
| Service-dependent suites skip | Set both TEST_* variables and use test:system; plain bun test permits unit-only runs |
| Preflight connection/queue-list failure | `bun run infra:status`, `bun run infra:logs`, test host/ports and local Docker health |
| CREATE/DROP DATABASE denied | Test database role permissions; fixtures need CREATE DATABASE and ownership for cleanup |
| Financial balance/event/cardinality assertion fails | Exact failing operation and its ledger/outbox assertions; preserve the seed/key/identity, do not add a fresh key to conceal replay failure |
| Unexpected HTTP status/body | Named HTTP case, shared error mapping and underlying storage log codes |
| Child/checkpoint timeout | First failing checkpoint, child exit and fixture cleanup; distinguish missing IPC/SQL progress from the intentionally held gate |
| Plain-text or secret-bearing log output | Shared/ORM/SDK diagnostic paths, JSON allowlist and redaction tests |
| Readiness hangs or a pool error kills a process | Operational deadline and idle-connection-loss cases; inspect safe readiness_pool/metrics_pool/orm_pool stage records |
| Counter mismatch but balances are correct | Commit versus replay/attempt semantics, exclusive inbox layer, reset state and process ownership |
| Duplicate publication after an uncertain send | Stable event IDs and downstream deduplication; delivery is at least once, not exactly-once broker publication |

Rerun the smallest failing file/scenario while diagnosing. Once a runtime fix passes targeted cases, run test:system again. Report the first failure and exit code rather than only quoting a later successful subset.

## Fixture boundaries and limits

The PostgreSQL fixture and recovery fixtures are support code under tests/integration/test-database.ts and tests/recovery; the fixtures subdirectories contain test-only subprocess entry points. Parents coordinate checkpoints, drain child output and close/kill children before removing fixtures. Deliberately inconsistent data or disabled triggers are confined to random disposable databases and never change production migrations.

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

The system command includes financial, JWT, provider/resource isolation, queue trust and real-Keycloak HTTP security acceptance. `test:auth:http` remains available independently for focused diagnosis; runtime acceptance separately checks actual-container behavior. These results do not establish production throughput or live cloud IAM enforcement. Live AWS IAM verification is deferred at the user's request. Add new suites to the catalog and update the verification record as the baseline changes.
