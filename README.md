# Distributed Wagering Processor

A local, self-contained wagering backend using Bun, NestJS, PostgreSQL, MikroORM and SQS through LocalStack. The [original challenge](CHALLENGE.md) is preserved for reference.

HTTP and SQS share atomic financial processing, wallet row locks and durable idempotency. The worker consumes queued requests, resumes pending references and publishes committed outbox events. Read-only reconciliation, structured logs and API/worker metrics are implemented. The local MVP is complete and verified; see [final sign-off](docs/MVP_SIGNOFF.md) for its tested revision and limits. Keycloak [realm provisioning](docs/KEYCLOAK_REALM.md), [JWT authentication](docs/JWT_AUTHENTICATION.md), [permissions/provider-wallet access](docs/RESOURCE_AUTHORIZATION.md), and [worker/SQS trust policies](docs/SQS_TRUST.md) are implemented. Health remains public. [Security acceptance](docs/SECURITY_ACCEPTANCE.md) covers real token expiry, isolation, signing-key rotation and restart; it is required by test:system. The [secured local walkthrough](docs/LOCAL_AUTH_SETUP.md) and reproducible real-Keycloak demo complete AUTH-08. Live AWS IAM verification is deferred, and full-scale stress findings stay tracked in [TASKS.md](TASKS.md).

## Quick start: isolated demonstration

Install **Bun 1.4.5** and start **Docker Desktop with Linux containers and Docker Compose**. From the repository root:

```powershell
bun install --frozen-lockfile
bun run demo
```

The demo builds pinned images and creates fresh PostgreSQL, LocalStack and Keycloak services on random localhost ports. It uses real tokens, hosted PKCE operator logins and the actual setup/token/grant CLIs to demonstrate permissions, provider isolation, financial replay, pending REFUND recovery, Keycloak recreation, API/worker restart and final reconciliation at 85.00 BRL. It cleans up its own containers/volume and leaves development data intact. Use `bun run demo --no-cache` for a clean application/dependency build. Results and logs go to `.demo/`; see [the demo guide](docs/LOCAL_DEMO.md) and [manual secured setup](docs/LOCAL_AUTH_SETUP.md).

See [LOCAL_DEMO.md](docs/LOCAL_DEMO.md) for the scenario, evidence and persistence limits. LocalStack state is ephemeral; the restart exercise keeps the broker running.

## Local development

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
bun install --frozen-lockfile
bun run infra:up
bun run auth:setup
bun run db:migrate
bun scripts/setup-queues.ts
bun run dev
```

In another terminal, run `bun run dev:worker`. Bun loads `.env`; the example uses PostgreSQL 5432, LocalStack 4566, Keycloak 8080, API 3000 and worker metrics 3001. Give additional host workers distinct WORKER_METRICS_PORT values. `infra:status` and `infra:logs` show dependency health/startup errors. Keycloak's local admin console is at `http://localhost:8080/admin/`, initially `admin` / `admin-local`; see [KEYCLOAK_LOCAL.md](docs/KEYCLOAK_LOCAL.md) for infrastructure and [KEYCLOAK_REALM.md](docs/KEYCLOAK_REALM.md) for managed clients, local identities and token acquisition. API authentication and permissions are enforced. Compose infrastructure startup does not implicitly run `auth:setup`; run it explicitly on a fresh environment or after managed configuration changes. The LocalStack host port is loopback-only; its public test credentials provide no IAM isolation. AWS queue provisioning requires reviewed [trust configuration and separate workload roles](docs/SQS_TRUST.md).

To run the application in regular Compose instead of host Bun processes:

```powershell
docker compose --profile app up -d --build --wait --wait-timeout 180
```

Setup applies migrations and provisions input, DLQ and integration-event queues before API/worker startup. Add `--scale worker=3` for three workers; each exporter gets a random localhost port. Regular Compose uses fixed API/database/broker ports. The isolated runtime command below starts three APIs and three workers without those conflicts.

## API and diagnostics

| Endpoint | Purpose |
| --- | --- |
| POST /wallets | Create a wallet, optionally with atomic opening funds |
| GET /wallets/:walletId | Current balance and wallet version |
| GET /wallets/:walletId/ledger | Cursor-paginated immutable ledger |
| POST /wallets/:walletId/reconciliation | Read-only wallet/ledger snapshot; inspect consistent/difference |
| POST /wagering/transactions | BET, WIN, LOSS, REFUND or ROLLBACK; requires Idempotency-Key |
| GET /wagering/transactions/:transactionId | Saved transaction and historical result |
| GET /providers/:providerId/wagering/transactions/:externalTransactionId | Lookup by external business identity |
| GET /health/live | Process liveness; no dependency calls |
| GET /health/ready | PostgreSQL and all three queues reachable |
| GET /metrics | API process observations and snapshot-consistent database gauges |

The host API defaults to http://localhost:3000. Business/metrics routes require `Authorization: Bearer <access_token>` plus their operation/resource permissions. Obtain provider/monitor tokens using `bun run auth:token provider-a` or `bun run auth:token wagering-monitor`, or operator credentials through `bun run auth:login`. An operator-manager creates wallets; an administrator grants provider access with `bun run auth:wallet grant provider-a <wallet-uuid>`. Existing/new wallets have no implicit provider grants. See [permissions and grant/revoke usage](docs/RESOURCE_AUTHORIZATION.md) and [JWT cache/outage behavior](docs/JWT_AUTHENTICATION.md). Worker metrics remain private; discover a Compose replica with `docker compose port --index 1 worker 3001`.

Money inputs are decimal strings in BRL; outputs always have two decimal places. Exact wager retries return their saved result/historical balance, not the current wallet balance. Malformed requests/conflicting identities are distinct from durable business rejections. Pending references resume asynchronously. Outbox publication is at least once to wager-events.fifo; consumers need durable eventId deduplication. See [HTTP examples and status codes](docs/HTTP_API.md) and the [processing contract](docs/PROCESSING_CONTRACT.md).

## Verification commands

| Command | Purpose |
| --- | --- |
| `bun run demo` / `bun run demo --no-cache` | Fresh real-Keycloak setup, operator/provider isolation, financial recovery and identity persistence walkthrough |
| `bun run test:system` | Require test services and Docker; run strict TypeScript, all discovered tests and real Keycloak security acceptance |
| `bun run test:runtime` | Isolated Docker multi-instance/crash/signal acceptance |
| `bun run test:auth:infra` | Isolated Keycloak fresh setup, issuer/network, database isolation and restart/recreation persistence checks |
| `bun run test:auth:realm` | Isolated realm provisioning, signed scoped tokens, real operator PKCE login, grant denials and configuration-update/restart checks |
| `bun run test:auth:http` | Actual API guard with real Keycloak tokens, zero-effect denials and warm/cold signing-key outage recovery |
| `bun run test:stress` | On-demand quick stress profile: 29 isolated Docker scenarios |
| `bun run test:stress --profile full` | All 36 stress scenarios, including crashes/outages and a ten-minute soak |
| `bun run test:load` | Sustained mixed HTTP/SQS workload with performance/resource reports |
| `bun run typecheck` | Strict TypeScript checking |
| `bun run test:unit` | Domain, application, transport/observability and command-guard tests |
| `bun run test:integration` | Real PostgreSQL schema, processing, HTTP and reconciliation tests |
| `bun run test:concurrency` | Three-process financial contention/restart tests |
| `bun run test:sqs` | Real PostgreSQL/LocalStack recovery and operational tests |

For full component verification after starting local infrastructure:

```powershell
$env:TEST_DATABASE_URL = 'postgresql://wagering:wagering@127.0.0.1:5432/wagering'
$env:TEST_SQS_ENDPOINT = 'http://127.0.0.1:4566'
bun run test:system
```

The test database role needs create/drop database permission. Fixtures use randomly named disposable databases/queues. Plain `bun test` permits service-dependent suites to skip if settings are absent; `test:system` fails instead. The demo/runtime commands create their own Docker services and need no TEST_* settings. See [TESTING.md](docs/TESTING.md) for coverage, evidence and targeted commands.

The [stress/load guide](docs/STRESS_TESTING.md) documents all 36 scenarios, quick/full profiles, scale/concurrency/seed/duration controls, direct scenario reruns, reports and cleanup. Stress/load commands also create their own isolated Docker services and do not target development data.

## Operations and design

The [operations runbook](docs/OPERATIONS.md) covers environment variables, migration/queue lifecycle, health, metrics/log diagnosis, reconciliation, DLQ inspection/replay, restart and shutdown. Normal `infra:down` retains the PostgreSQL named volume, while recreated LocalStack loses broker state. Reprovisioning queues does not reconstruct already-published events.

The [architecture](ARCHITECTURE.md) explains Money mappings, READ COMMITTED wallet/inbox locks, persistent replay, database invariants, retries, reference schedules, outbox leases and operational trade-offs. Detailed references: [SQS recovery](docs/SQS_RECOVERY.md), [background workers](docs/RECOVERY_WORKERS.md), [logging](docs/LOGGING.md), [metrics](docs/METRICS.md), [runtime acceptance](docs/RUNTIME_ACCEPTANCE.md) and the [requirements audit](docs/ACCEPTANCE_CHECKLIST.md). [TASKS.md](TASKS.md) keeps the agreed delivery/authentication order.
