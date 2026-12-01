# Distributed Wagering Processor

Backend scaffold for the [original challenge](CHALLENGE.md). The original document is preserved verbatim for reference.

## Status

Implemented: project structure, NestJS bootstrap, API/worker entry points, environment validation, health endpoints, local infrastructure, queue setup, reversible migrations, core domain models, five MikroORM entity mappings, financial schema constraints, and wallet creation/lookup/ledger endpoints.

The shared wager use case handles BET, WIN, LOSS, REFUND, and ROLLBACK with atomic PostgreSQL persistence, ledger, inbox/outbox, and durable saved-result replay. Core concurrency acceptance passes with three independent Bun processes. The Nest SQS consumer now supports persistent inbox deduplication, post-commit acknowledgement, visibility heartbeats, retries/DLQ, graceful drain, and recovery after crashes before/after commit. Wagering HTTP endpoints, reconciliation, reference/outbox workers, metrics, and the remaining messaging fleet/publisher acceptance are still pending. Authentication is deferred.

The financial milestone follows [the processing contract](docs/PROCESSING_CONTRACT.md), [concurrency acceptance](tests/concurrency/README.md), and [SQS recovery protocol](docs/SQS_RECOVERY.md). Tests use real PostgreSQL and LocalStack, with disposable resources for recovery scenarios. Step 5.5 brings SQS recovery ahead of the wagering HTTP endpoints, which remain the next feature.

## Requirements

- Bun 1.x
- Docker with Docker Compose

## Local development

```powershell
Copy-Item .env.example .env
bun install
bun run infra:up
# Wait for PostgreSQL and LocalStack to become healthy.
bun run db:migrate
bun scripts/setup-queues.ts
bun run dev
```

In another terminal, `bun run dev:worker` starts the SQS consumer. It processes input messages; reference retry and outbox publication workers are not implemented yet.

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

This starts three real SQS consumers sharing PostgreSQL. Core financial concurrency and broker redelivery are tested; further consumer fleet/shutdown and outbox publisher acceptance remain scheduled work.

## Commands

| Command | Purpose |
|---|---|
| `bun run typecheck` | Strict TypeScript checking |
| `bun run test:unit` | Run domain tests |
| `bun run test:integration` | Run opt-in PostgreSQL schema tests |
| `bun run test:concurrency` | Run opt-in three-process PostgreSQL acceptance tests |
| `bun run test:sqs` | Run opt-in real LocalStack/PostgreSQL recovery tests |
| `bun run db:migrate` | Apply pending SQL migrations |
| `bun run db:rollback` | Revert the most recent migration |
| `bun run infra:down` | Stop local infrastructure, retaining database volume |

After the first successful install, commit the generated `bun.lock` and switch container installs to `bun install --frozen-lockfile` for reproducibility.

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
