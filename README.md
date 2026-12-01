# Distributed Wagering Processor

Backend scaffold for the [original challenge](CHALLENGE.md). The original document is preserved verbatim for reference.

## Status

Implemented: project structure, NestJS bootstrap, API/worker entry points, environment validation, health endpoints, local infrastructure, queue setup, reversible migrations, core domain models, five MikroORM entity mappings, financial schema constraints, and wallet creation/lookup/ledger endpoints.

HTTP submission/lookups use the shared processor with atomic PostgreSQL persistence and durable replay. The Nest worker hosts SQS consumption, durable reference retries, and leased outbox publication. Tests cover three-process financial/SQS concurrency, bounded shutdown, reference rollback, and publisher crash recovery. Reconciliation/metrics and final delivery remain pending. Authentication is deferred.

See the [HTTP API and examples](docs/HTTP_API.md), [processing contract](docs/PROCESSING_CONTRACT.md), [concurrency acceptance](tests/concurrency/README.md), [SQS recovery protocol](docs/SQS_RECOVERY.md), and [background workers](docs/RECOVERY_WORKERS.md). Tests use real PostgreSQL/LocalStack with disposable resources.

Use `bun run test:system` for complete verification with required service settings; see [testing instructions and coverage](docs/TESTING.md). This command fails if infrastructure settings are missing, so it cannot silently produce a unit-only acceptance run.

Read-only wallet reconciliation, [shared structured logging](docs/LOGGING.md), and [API/worker metrics](docs/METRICS.md) complete MVP-11. [Combined operational acceptance and diagnosis](docs/OPERATIONAL_ACCEPTANCE.md) cover contention, outages, recovery, hard deadlines, and observability failures. Next is MVP-12 delivery acceptance.

The [requirements and acceptance checklist](docs/ACCEPTANCE_CHECKLIST.md) maps implemented behavior to tests and tracks the remaining delivery gaps. Run `bun run test:runtime` for isolated Docker acceptance with three APIs and three workers; see [runtime acceptance](docs/RUNTIME_ACCEPTANCE.md). Run `bun run demo` for the [reproducible local demonstration](docs/LOCAL_DEMO.md), including migration/queue reruns, reference recovery, restart and reconciliation.

MVP-12.1 through MVP-12.3 are complete. Next is MVP-12.4: delivery documentation and runbook.

## Requirements

- Bun 1.4.5 (matching packageManager and the pinned Docker image)
- Docker with Docker Compose

## Local development

```powershell
Copy-Item .env.example .env
bun install --frozen-lockfile
bun run infra:up
# Wait for PostgreSQL and LocalStack to become healthy.
bun run db:migrate
bun scripts/setup-queues.ts
bun run dev
```

In another terminal, `bun run dev:worker` starts SQS intake, reference retries, and outbox publication. Provision all three queues first. Multiple worker instances may share the same database and queues.

- `GET http://localhost:3000/health/live`: process is alive.
- `GET http://localhost:3000/health/ready`: PostgreSQL and all three SQS queues are reachable; returns 503 otherwise.

## Containerized application

```sh
docker compose --profile app up --build
```

The setup service runs migrations and creates queues before API and worker startup. To start three worker processes:

```sh
docker compose --profile app up --build --scale worker=3
```

This starts three real SQS consumers sharing PostgreSQL. Core concurrency, broker redelivery, continuous fleet operation, and shutdown/receipt races are tested. Compose gives workers 40 seconds to stop; the application uses a 25-second drain plus two five-second cleanup bounds. Outbox publisher acceptance remains scheduled work.

## Commands

| Command | Purpose |
|---|---|
| `bun run demo` | Run an isolated Docker demonstration, record evidence and clean up |
| `bun run demo --no-cache` | Run the demo with an uncached frozen Docker build |
| `bun run test:runtime` | Verify production entry points, multi-instance/crash/signal recovery in Docker |
| `bun run test:system` | Require real test services, type-check and run the complete test suite |
| `bun run typecheck` | Strict TypeScript checking |
| `bun run test:unit` | Run domain tests |
| `bun run test:integration` | Run opt-in PostgreSQL schema tests |
| `bun run test:concurrency` | Run opt-in three-process PostgreSQL acceptance tests |
| `bun run test:sqs` | Run opt-in real LocalStack/PostgreSQL recovery tests |
| `bun run db:migrate` | Apply pending SQL migrations |
| `bun run db:rollback` | Revert the most recent migration |
| `bun run infra:down` | Stop local infrastructure, retaining database volume |

The committed `bun.lock` is used for frozen host/container installs. Bun, PostgreSQL and LocalStack Docker images are pinned by digest. See [demo setup and persistence scope](docs/LOCAL_DEMO.md) for clean setup, safe reruns and ephemeral broker behavior.

For database tests, start PostgreSQL and run:

```powershell
$env:TEST_DATABASE_URL = 'postgresql://wagering:wagering@localhost:5432/wagering'
bun run test:integration
Remove-Item Env:TEST_DATABASE_URL
```

The test role needs permission to create a disposable database. Tests remove that database afterward and do not reset the application database.

For SQS recovery, also set `$env:TEST_SQS_ENDPOINT = 'http://localhost:4566'` before `bun run test:sqs` or the full `bun test`. Without both test variables, the recovery suite is skipped. It creates/deletes its own test queue pairs rather than purging application queues.

## Wallet API

The API exposes these endpoints without authentication during this MVP stage:

| Method | Path | Behavior |
|---|---|---|
| POST | `/wallets` | Create a wallet; funded openings atomically record OPENING, ledger credit, and two outbox events |
| GET | `/wallets/:walletId` | Return player, exact balance, and wallet version |
| GET | `/wallets/:walletId/ledger?limit=50&cursor=...` | Return `{ items, nextCursor }`; limit 1–100 |

```powershell
$body = @{ playerId = [guid]::NewGuid().ToString(); initialBalance = @{ amount = '100.00'; currency = 'BRL' } } | ConvertTo-Json
$wallet = Invoke-RestMethod -Method Post -Uri http://localhost:3000/wallets -ContentType application/json -Body $body
Invoke-RestMethod -Uri "http://localhost:3000/wallets/$($wallet.id)"
Invoke-RestMethod -Uri "http://localhost:3000/wallets/$($wallet.id)/ledger"
```

Only BRL is accepted at the HTTP boundary. Monetary input is a decimal string with at most two fractional digits; output always uses two. Zero funding creates no transaction, ledger entry, or event. Duplicate player/currency returns 409. Invalid input/cursor returns 400, missing wallet 404, transient storage failure 503, and unexpected storage failure 500. Error bodies include stable `code` values and no database details.

Ledger cursors are opaque, versioned, and bound to the wallet. Pass `nextCursor` back unchanged. Ordering is ascending by creation timestamp then entry ID, with exact timestamp comparison in PostgreSQL. Paging is over the live ledger rather than a frozen multi-request snapshot. Outbox rows are durable but remain unpublished until the publisher worker is implemented.

See [ARCHITECTURE.md](ARCHITECTURE.md) for boundaries and [TASKS.md](TASKS.md) for the implementation backlog.
