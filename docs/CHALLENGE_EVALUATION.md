# Section 14 evaluation — 2026-12-02

This review follows the eight weighted areas and eight automatic-fail conditions in [CHALLENGE.md §14](../CHALLENGE.md). It combines a fresh `bun run test:system` execution with inspection of production code, schema and delivery documentation. Test infrastructure is isolated from development services. No financial implementation changes were needed to prepare this assessment.

Execution result: **passed** on commit `3d90f5b495520accdbd4e869687ec9552661afe5`. The complete `bun run test:system` command exited 0: strict TypeScript, **518 tests in 36 files** (zero failures, 130.39 seconds), **11 production runtime scenarios**, **20 real-Keycloak checks**, and **actual broker-replacement recovery** all passed. All generated test projects were cleaned up. Current source/report hashes and individual stage outcomes are retained in [evaluation evidence](evidence/2026-12-02/challenge-evaluation.json).

## Weighted areas — 100 available points

The challenge specifies area weights, not an item-by-item deduction formula. These are evidence-based readiness assessments, not awarded marks or a guaranteed 100/100. Architecture clarity, simplicity and documentation quality still require reviewer judgment. Authentication has no scoring weight.

| Area | Available points | Verification and evidence |
| --- | ---: | --- |
| Financial correctness | 20 | Exact decimal and large-value/currency tests; all five public operations and full reversals; nonnegative balances; immutable ledger; atomic commit/rollback; read-only reconciliation. Three seeded 75-operation sequences compare production results/ledger with an independent bigint-cent oracle and replay every historical outcome after reopening the ORM. See `domain.test.ts`, `schema.test.ts`, `financial-sequences.test.ts`, `wager-processing.test.ts` and `wallet-reconciliation.test.ts`. |
| Concurrency | 20 | Real races across three independent processes and actual three-API/three-worker containers. Two 80.00 BRL bets against 100.00 BRL must yield one success, one insufficient-funds rejection, one debit and 20.00 BRL. A locked wallet must not stop other wallets. Wallet-scoped PostgreSQL row locks and bounded SQL retries prevent lost updates. See `wager-concurrency.test.ts`, `sqs-hardening.test.ts` and runtime acceptance. |
| Idempotency | 15 | Fifty parallel copies produce one effect and saved replay; changed payloads conflict; database key/provider-external/inbox constraints persist across fresh ORM, process replacement and service restart. Replays retain the historical observed balance after later transactions. HTTP/SQS share the same financial use case and durable identities. See `wager-idempotency.test.ts`, `wager-concurrency.test.ts` and `sqs-recovery.test.ts`. |
| Messaging and failures | 15 | Real SQS/SQL inbox-outbox atomicity, uncommitted-event invisibility, concurrent publishers, lease fencing, bounded retry/DLQ, post-commit/pre-ACK death, uncertain send recovery, reference continuation, idle/in-flight SIGTERM and restart reconciliation. Actual disposable broker replacement verifies controlled published-event reconstruction plus pending continuation and durable consumer deduplication. See `outbox-hardening.test.ts`, `recovery-workers.test.ts`, `sqs-hardening.test.ts`, runtime and broker recovery acceptance. |
| Modeling and architecture | 10 | Reviewed private/protected constructors and factories, explicit terminal transitions, immutable Money/ledger, domain independence from NestJS/ORM, application ports and infrastructure adapters. READ COMMITTED wallet locking, exact ORM mappings, retry policy and operational limits are explained in [ARCHITECTURE.md](../ARCHITECTURE.md). Simplicity/maintainability remain qualitative judgments. |
| Tests | 10 | Real pinned PostgreSQL/LocalStack containers; independent Bun processes and production entry points; gated real races, fault injection, independent arithmetic oracle and seeded sequences. Main runner requires services and fails on a failed stage, rather than accepting service-dependent skips. Focused simulated failures supplement real integration tests; they do not replace SQL/SQS. See [TESTING.md](TESTING.md) and [CONTAINER_TESTING.md](CONTAINER_TESTING.md). |
| Observability | 5 | Correlated safe JSON logs; transaction/replay/retry/DLQ/lock/publication metrics; snapshot-consistent durable gauges; public liveness and bounded readiness; discrepancy diagnosis. Operational tests cover database/broker outages and failure of logs/metrics without changing financial outcomes. See `structured-logging.test.ts`, `metrics.test.ts` and `operational-integration.test.ts`. |
| Documentation | 5 | Reviewed README setup/API/test commands; architecture boundaries, ORM/Money mapping, transaction strategy, trade-offs and limitations; linked operations, authentication and controlled recovery procedures. Fresh isolated test startup also verifies executable container setup. Existing demo evidence is historical and is not represented as a new demo run. |
| **Total covered by the assessment** | **100** | Coverage of all eight areas does not itself award all available points. |

Test filenames above resolve within [the test catalog](TESTING.md#test-catalog). The executable production-entry-point checks are [scripts/test-runtime.ts](../scripts/test-runtime.ts) and [scripts/test-broker-recovery.ts](../scripts/test-broker-recovery.ts).

## Automatic-fail conditions

Each row asks whether the prohibited failure was observed, rather than whether the failure itself “passed.” The conclusion is bounded by the inspected revision and executed scenarios.

**Result: none of the eight automatic-fail conditions was observed.** Financial, concurrency, idempotency, messaging and observability checks passed; the architecture and documentation criteria were reviewed against the implementation and test evidence. All eight weighted areas have supporting evidence, with the qualitative scoring caveat above.

| Automatic-fail condition | Inspection and executable check |
| --- | --- |
| JavaScript `number` for money | `Money` wraps decimal.js with precision 50; contracts and persistence records carry amount/balance strings; MikroORM uses `DecimalType('string')` mapped to `NUMERIC(20,2)`. Reviewed production numeric conversions handle nonfinancial counts, durations, pagination and ports. Exact arithmetic and values beyond Number's safe integer precision are tested. |
| Negative balance caused by a race | Competing 80.00 BRL bets, hot-wallet/fleet tests, row-lock checks and schema nonnegativity safeguards. Assert one accepted debit and a nonnegative 20.00 BRL final balance, with balance/ledger agreement. |
| Duplicate debit or credit | Parallel duplicate submission and queue redelivery tests assert one transaction/financial effect; competing refunds and seeded reversals test credit uniqueness; process/worker death after commit must safely replay the original result. Broker event duplication is permitted, with durable downstream deduplication; it is not a duplicate financial movement. |
| Idempotency only in memory | SQL unique identities, saved result and inbox records; replay after new ORM, replacement process and all API/worker restarts. No cache is the source of the financial idempotency guarantee. |
| Correctness only with one instance | Three actual API and three worker containers, independent connections/processes, shared durable identities, competing writes and restart checks. |
| Publication before financial commit | Financial store persists outbox in the same SQL transaction as wallet/ledger/inbox. Separate publishers cannot read uncommitted rows. Immediate/deferred write failures roll back the entire bundle; the outbox test explicitly holds an uncommitted insert and asserts no publication. |
| No auditable ledger | Every applied movement has exact before/after amounts and transaction identity. Database checks require matching movement, enforce uniqueness/arithmetic and reject ledger UPDATE/DELETE/TRUNCATE. Independent seeded ledger comparison, reconciliation and final runtime audits verify persisted history. |
| Tests completely replace PostgreSQL and SQS with mocks | The fresh main run uses actual Docker PostgreSQL and LocalStack, real MikroORM/SDK calls and actual application/worker processes. Deterministic identities, fault gates and simulated transport errors are supplementary focused cases. |

## Limits retained for presentation

- These checks support financial/distributed correctness under the tested conditions; they do not prove every possible failure or load schedule.
- Full-scale ST-06 intermittent 503s and ST-36 backlog/drain findings remain deferred, as requested. They are not erased by this run. The challenge defines no RPS target and makes load testing optional; a transient HTTP error alone is not one of the eight listed eliminatory conditions. Its financial effects must still remain atomic and retry-safe.
- `FAILED` is reserved for explicitly proven permanent accepted failures, with no automatic generic-error recorder. Unknown/transient/uncertain storage errors do not invent terminal financial outcomes. See [the agreed policy](BROKER_RECOVERY.md).
- LocalStack replacement loses unaccepted intake and unarchived DLQ state. Controlled replay reconstructs retained published outbox envelopes with stable IDs; pending outbox rows publish normally. It does not establish full broker durability or exactly-once delivery.
- Live AWS IAM verification remains deferred. No production certification or numerical reviewer score is claimed.
