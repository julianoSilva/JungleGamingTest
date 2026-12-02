# On-demand stress and load testing

This suite exercises production API/worker containers with real PostgreSQL, LocalStack and Keycloak. Successful financial and diagnostic calls use real service-account or hosted-PKCE operator tokens, with expiry-aware acquisition shared across concurrent requests. Runtime/stress deployments install no fixture JWKS or automatic wallet-grant trigger. Trusted setup grants each workload wallet explicitly; ST-37/38/39 deliberately use invalid or insufficient identities. See [container testing](CONTAINER_TESTING.md).

## Commands

Install Bun 1.4.5 dependencies using `bun install --frozen-lockfile` and start Docker Desktop with Linux containers. No application `.env` changes, manual database setup, TEST_* settings or cloud account are needed.

```powershell
# Default quick profile: 32 bounded scenarios, 1,000-operation scale, concurrency 20.
bun run test:stress

# Full profile: all 39 scenarios, 10,000-operation scale, concurrency 50,
# including a ten-minute sustained workload and real crash/outage recovery.
bun run test:stress --profile full

# All scenarios at a smaller scale with a short soak, useful for development.
bun run test:stress --profile full --operations 1000 --concurrency 20 --duration 10

# Rerun selected cases with the same workload seed.
bun run test:stress --scenarios 7,8,25-30 --seed 2026 --operations 1000

# Authentication prechecks (ST-37/38/39), then sustained workload: defaults to 600 seconds, concurrency 50.
bun run test:load
bun run test:load --duration 30 --concurrency 10

# Discover all scenarios/options without starting Docker.
bun run test:stress --list
bun run test:stress --help
```

Both commands are standalone runners and are intentionally excluded from ordinary `bun test` discovery and `test:system`. The new CLI/scheduler/measurement/cleanup unit tests are part of `test:system`. Commands exit nonzero on invalid configuration, failed checks, timeouts or interruption. Scenarios fail fast, retain the failing scenario/evidence and clean up; unselected cases are listed explicitly in reports.

| Option | Quick default | Full/load default | Meaning |
| --- | --- | --- | --- |
| --profile | quick | load defaults to full | quick or full |
| --operations | 1000 | 10000 | Workload scale, 100–100000; bulk cases derive batches as max(5, ceil(value / 20)) |
| --concurrency | 20 | 50 | Maximum scheduled jobs, 1–200; actual requests spread across three APIs |
| --seed | 2026 | 2026 | Unsigned 32-bit seed; actor-specific deterministic financial choices |
| --duration | 30 | 600 | ST-36 workload duration in seconds, 3–3600; does not limit the whole suite |
| --drain-timeout | 90 | 300 | Seconds per publication/event-drain phase, 90–1800; increase for larger backlogs/slower hardware |
| --scenarios | Quick selection | 1–39 | Comma-separated IDs/numbers/ranges, e.g. ST-01,7,25-30; unavailable with test:load |

The operation setting is a scale parameter, not an exact total request count or a cap on the timed workload. Some cases use smaller checkpoint fixture sets; ST-36 runs until its duration expires and then settles in-flight requests. Reports record actual traffic/operations. A seed reproduces actor choices; random fixture UUIDs, scheduling, concurrent winning outcomes and the number of operations completed in a timed run can differ.

## Scenario catalog

Every completed case ends with financial/inbox invariants and committed-event verification. The full profile includes all rows. Quick omits ST-24/25/26/28/29/30/36, whose retry, visibility, lease and outage waits make them slower.

| ID | Scenario and principal assertions |
| --- | --- |
| ST-01 | Concurrent funded openings: one opening, ledger credit and event pair per wallet |
| ST-02 | Duplicate wallet races: one success, conflict losers without orphan effects |
| ST-03 | Zero funding and reads: no opening/ledger/events |
| ST-04 | Repeated 0.01 debit/credit pairs: exact balance and version |
| ST-05 | Maximum balance and overflow: exact strings, rejection without partial movement |
| ST-06 | Invalid inputs/headers/currency/IDs mixed with valid operations |
| ST-07 | Duplicate HTTP storm across three APIs: one effect and saved replays |
| ST-08 | Concurrent HTTP/SQS duplicates: persistent cross-transport identity and completed inbox |
| ST-09 | Same key/divergent business payload: conflicts without extra effects |
| ST-10 | Provider/external ID under different keys: one winner, external-identity conflicts |
| ST-11 | Many 80 BRL bets against 100 BRL: one debit, final 20 BRL |
| ST-12 | Locked hot wallet: independent wallets complete while it waits |
| ST-13 | Seeded BET/WIN/LOSS/REFUND/ROLLBACK with independent bigint-cent balances, versions and every ledger row |
| ST-14 | LOSS batches: processed events without balance/version/ledger movement |
| ST-15 | Competing REFUNDs: exactly one successful reversal |
| ST-16 | Competing ROLLBACKs of BET/WIN/REFUND: correct inverse movement and uniqueness |
| ST-17 | Provider/player/wallet/round/currency/amount mismatch: appropriate request/business rejection or durable missing reference; no movement |
| ST-18 | Spend versus rollback of credited funds: one success, distinct insufficient-funds code |
| ST-19 | Out-of-order REFUND/ROLLBACK batches resume original identities |
| ST-20 | Missing references retain schedules while resolvable work progresses |
| ST-21 | Expiry: one rejection event, original identity and no movement |
| ST-22 | Duplicate application messages and reordered FIFO groups: correct inbox and financial effects |
| ST-23 | Malformed queue traffic alongside valid groups: DLQ classification and independent progress |
| ST-24 | Scoped storage-failure trigger: actual retries, recovery, retry exhaustion/DLQ, atomic rollback and no fabricated FAILED |
| ST-25 | SIGKILL before commit at an observed wallet lock: rollback and natural original-message redelivery |
| ST-26 | SIGKILL after commit/before ACK with co-abandoned publisher claim: original inbox timestamp, saved replay and natural visibility/lease recovery |
| ST-27 | Two publisher IPs observed sharing an outbox backlog; complete committed-event delivery |
| ST-28 | Publisher death before send/after broker acceptance: stable event identity and one durable downstream effect |
| ST-29 | Stop/restart only the isolated PostgreSQL container: bounded failure, liveness, readiness/scrape failures, persisted data and original-key recovery |
| ST-30 | Isolated broker transport outage: HTTP commits, queued delivery and eventual backlog drain |
| ST-31 | Large/live ledger pagination: stable existing entries, no duplicate pages, wallet-bound cursor |
| ST-32 | Both transaction lookups and saved historical replay during later balance changes |
| ST-33 | Concurrent writers and read-only reconciliation snapshots |
| ST-34 | All exporters, public health, bounded labels/identity omission, correlation/token redaction and a restored diagnostic-only discrepancy fixture |
| ST-35 | Repeated graceful API/worker fleet restart: lifecycle logs, saved outcomes and financial state preserved |
| ST-36 | Timed seeded HTTP/SQS mix, duplicate bursts, broker fault windows, independent oracle, resource/metric samples and final backlog settlement |
| ST-37 | Concurrent missing/tampered credentials and forbidden caller permissions; no financial/inbox/outbox effects |
| ST-38 | Cross-provider lookups/global-key replay and current grant revocation, including shared-wallet balance access |
| ST-39 | Actual Keycloak token expiry, no-effect denial, valid replacement and coalesced concurrent token acquisition |

## Financial oracle and reports

The mixed workloads use an independent bigint-cent model rather than production Money/decision helpers. Each actor owns a wallet and submits serial modeled operations while actors run concurrently; separate contention cases verify legal nondeterministic winners on shared wallets. Expected rejections, historical replay, wallet versions and every ledger before/after balance are checked. All cases additionally verify balance equals ledger sum, transaction-to-ledger cardinality, completed inboxes and correct published event envelopes.

Generated files are `.stress/<project>.json` and `.stress/<project>.log`, ignored by Git and Docker builds. JSON includes selected/unselected scenarios, options/seed, actual versions, entry-point PIDs, per-case outcomes/durations, final database audit, clock adjustments and cleanup status.

Measurements include per-channel request/status/error counts, average throughput, mean/max latency and p50/p95/p99. Up to 8192 latency samples per channel use bounded reservoir sampling; percentile sample size is reported. Global throughput includes setup/check/drain elapsed time; per-case figures include that case's checks. ST-36 separately records completed logical operations, actual workload duration and operations/second. These are closed-loop harness observations, not maximum server capacity or externally validated RPS. Expected fault-induced 5xx/transport errors remain in the measurements; case assertions determine pass/fail.

HTTP timing covers helper-managed JSON requests; sustained metric sampling has a separate http.metrics channel, and sqs.send counts input sends rather than every broker control/receive/delete RPC. For comparisons, retain `git rev-parse HEAD` and `git status --short` alongside the report and record other host workloads; a dirty working tree or unrelated concurrent load can change results.

Sustained workloads sample Docker CPU/memory/PIDs for APIs, workers, PostgreSQL, LocalStack and the transport proxy. Per-target Prometheus observations retain retry/lock-conflict/duplicate/DLQ/send counters and backlog/lag/reference/current-status gauges. Do not sum replicated database gauges; counters reset on process restart. Raw trends help investigate leaks, but there is no uncalibrated assertion proving an absence of memory leaks. No universal latency/RPS/memory threshold is imposed before measuring the target hardware. Outage cases report recovery time, and each case records total settlement duration.

An unexpected 5xx outside an intentional outage fails its case and can indicate capacity pressure rather than a financial invariant violation. Inspect the error/status distribution and rerun with lower concurrency before interpreting the cause. Increasing drain timeout allows a larger asynchronously accepted backlog to settle; it does not remove any financial or event assertions.

## Fault scope, natural waits and isolation

Each invocation creates `wager-stress-<12 hex digits>` with fresh PostgreSQL/LocalStack services, three API instances, three workers, a broker fault proxy and random localhost ports. No existing deployment URL or database endpoint is accepted. The harness uses only its own generated project's IDs for faults and cleanup. The persistent downstream event inbox is a test fixture, not a production consumer.

Consumer crash cases use natural 30-second SQS visibility. ST-26 also allows the natural 60-second outbox lease to expire. Cancelled LocalStack long polls can outlive disconnected workers, so controlled stops/restarts allow a 21-second emulator settling period outside measured restart times.

ST-17/20/21 explicitly advance reference deadlines in the isolated database instead of waiting 24 hours. ST-28 explicitly expires the isolated publisher lease, and randomizes only transport deduplication IDs to expose stable duplicate event IDs after a confirmed send. ST-24 installs/removes a scoped failure trigger in the disposable database. ST-34 uses session-local trigger bypass to create and then restore a dedicated discrepancy fixture; application reconciliation never repairs it. Every adjustment is deliberate and reported; financial assertions are not bypassed.

Ctrl+C/SIGTERM requests cooperative cancellation, drains scheduled helper work and enters cleanup. An in-progress Docker command may finish or reach its deadline first. A forced process kill/power loss cannot guarantee cleanup; use the exact project name from the JSON report:

```powershell
$env:ACCEPTANCE_PROJECT = 'wager-stress-012345abcdef' # Replace with the report's actual project.
docker compose -p $env:ACCEPTANCE_PROJECT -f tests/stress/compose.yaml down --volumes --remove-orphans
Remove-Item Env:ACCEPTANCE_PROJECT
```

Normal completion/failure removes only the generated project's containers/network/database volume. Reports and downloaded images/build cache remain. Existing development services and data are preserved. LocalStack remains an emulator with ephemeral broker state; these tests do not establish cloud IAM or production broker-replacement durability.

## Recorded verification

Verified on 2026-12-01 against the uncommitted stress-suite working tree on `d1e340d`, with Bun 1.4.5, PostgreSQL 17.12, LocalStack 4.14.0, Docker 29.10.1 and Compose 5.8.1:

| Run | Observed result / local JSON report |
| --- | --- |
| `bun run test:stress` | 29/29 selected quick scenarios passed; wager-stress-d987fd61d1b2; cleanup completed |
| `bun run test:stress --profile full --operations 1000 --concurrency 20 --duration 10` | 36/36 passed; wager-stress-82d499ab6c53; 4,859 logical events, one observed duplicate, final financial audit passed; cleanup completed |
| `bun run test:load --duration 30 --concurrency 10` | ST-36 passed; wager-stress-48901dc12dbc; 3,342 modeled operations plus 1,695 duplicate requests, two broker fault windows, 5,958 logical events; cleanup completed |
| Additional event-cardinality audit run: `--scenarios 13,19-24,34,36 --operations 1000 --concurrency 10 --duration 5` | Nine relevant cases rerun with the strengthened per-transaction processed/rejected/pending/balance-event audit; wager-stress-a77abd701f05; cleanup completed |
| `bun run test:system` with both local TEST_* settings | Strict TypeScript passed; 416 tests across 26 files passed, zero failures/service-dependent skips; runner duration 142.35 seconds |

The combined 2026-12-01 full run used a short soak and smaller traffic scale. The default 10,000-operation-scale / 50-concurrency / 600-second profile was not run during that initial verification; its later results are recorded below. Timed phases may exceed requested offering time while in-flight queue deliveries settle; the standalone 30-second run recorded 54.26 seconds including that settlement, before its final audits/cleanup. Several initial verification stacks ran concurrently, so those performance figures are functional-run observations, not a dedicated capacity baseline.

Initial development runs exposed two harness issues: a wallet/player mismatch correctly returns request validation 400 rather than a persisted business rejection, and Docker can reassign PostgreSQL's published host port after stop/start. Both expectations/observer handling were corrected and the failed paths rerun. Concurrent harness SQL observations are explicitly serialized. No production financial processing code changed. Earlier failed reports remain available alongside successful runs under `.stress/`; only passing runs are listed above.

## Full-scale run on 2026-12-02

Curated machine-readable results, the original failing attempt, successful retest, query plan and financial snapshots are [committed under docs/evidence/2026-12-02](evidence/2026-12-02/README.md). Large raw artifacts remain local; their hashes and any abbreviation are documented there.

The complete test request exercised all 36 cases at the documented full settings: operation scale 10000, concurrency 50, seed 2026, a 600-second soak and 300-second drain timeout. Regression/runtime/demo checks finished before stress execution so separate test jobs did not compete with the soak. Docker Desktop initially needed starting; PostgreSQL and LocalStack were then started with existing volumes retained.

| Check | Result |
| --- | --- |
| Frozen install / strict TypeScript | Passed; dependency resolution unchanged |
| `bun run test:system` | 416 tests in 26 files passed, zero failures/service-dependent skips; 146.55 seconds |
| `bun run test:runtime` | Ten scenarios passed; wager-acceptance-71406305b669 |
| `bun run demo` | Passed; wager-demo-199560248d13, final consistent 85.00 BRL |
| `bun run test:stress --profile full` | ST-01–05 passed; ST-06 failed with eight 503 STORAGE_UNAVAILABLE responses; wager-stress-b2218c475ace |
| Focused full-scale ST-06 rerun | Passed on a fresh stack with the same operation scale/concurrency; wager-stress-199be4836745. The original failure remains recorded |
| Full-scale continuation `--profile full --scenarios 7-36` | ST-07–35 passed; ST-36 completed offering traffic but failed its publication-drain deadline; wager-stress-f25ab7e3e12c |

**Overall: the full-scale stress acceptance did not pass.** Every scenario was exercised, and 35 distinct scenarios passed at least once across the original run, focused retest and continuation. This is not a single clean 36/36 run.

Two findings remain open:

Follow-up: the [503 investigation](503_INVESTIGATION.md) reproduced pool-timeout 503s under deliberate contention and added a safe diagnostic code. Four natural ST-06 diagnostic runs passed; the original intermittent trigger remains unproven.

Outbox follow-up: [migration 0003 removes the backlog scan/sort](OUTBOX_OPTIMIZATION.md). All 418 regression tests passed, but a fresh full-default ST-36 retest still exceeded the drain deadline with 149802 events pending. The query improvement is verified; full stress acceptance remains open.

1. **Intermittent hot-wallet availability pressure.** ST-06 recorded eight transient 503 responses during its valid/invalid traffic mix. Logs classified the failures as transient storage errors; their safe diagnostic code was UNKNOWN_ERROR. The isolated retest passed, so the exact trigger is not established. Pool/acquisition pressure and client backoff need investigation; a successful retest does not remove the initial failure.
2. **Outbox claim throughput degrades with backlog.** During the ten-minute soak, unpublished events grew into the hundreds of thousands. A read-only EXPLAIN showed `Seq Scan -> Sort(occurred_at,id) -> LockRows -> Limit 1` for each claim. The existing due index starts with next_attempt_at and did not supply that ordering for this workload. At the five-minute recovery deadline, **286737 events remained unpublished**, and ST-36 failed with `outbox drain including natural leases`. Those events were still persisted in the outbox before deliberate fixture cleanup; this is not evidence that financial processing lost them.

The soak's helper-managed HTTP workload recorded 221935 requests with no 5xx/transport errors during that scenario, plus 34043 confirmed input sends and 684 successful metric scrapes. Read-only financial snapshots during and after traffic found **zero wallet/ledger discrepancies**; the post-traffic snapshot contained 176574 persisted transactions. ST-36 did not finish all final acceptance checks, so these observations do not imply an overall stress pass.

Recommended follow-up is to optimize the outbox claim ordering/index and measure publication/drain rates, then investigate the intermittent storage/pool pressure and rerun the same full profile. No production code, schema, retry policy, assertion or timeout was changed to make this run pass.

All generated test projects/volumes were removed; original development PostgreSQL/LocalStack remained healthy. Source fingerprint `f46ea4738b14853c7a4858b5a6dc138462de4b101d752b4203ee98433719485f` confirmed unchanged runtime inputs. Evidence is retained locally in `.stress/complete-2026-12-02-summary.json`, the referenced project JSON/log reports, `.stress/complete-2026-12-02-outbox-observation.json`, `.stress/complete-2026-12-02-soak-observations.jsonl`, and `logs/.complete-2026-12-02-*.log` files (originally captured in the project root). The observed Docker allocation was 16 CPUs and 16712073216 bytes of memory; Bun/PostgreSQL/LocalStack versions match the initial verification.
