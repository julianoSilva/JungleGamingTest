# Distributed Wagering Processor

Backend scaffold for the [original challenge](CHALLENGE.md). The original document is preserved verbatim for reference.

## Status

Implemented: project structure, NestJS bootstrap, API/worker entry points, environment validation, health endpoints, local infrastructure, queue setup, reversible migrations, core domain models, five MikroORM entity mappings, financial schema constraints, and wallet creation/lookup/ledger endpoints.

The shared wager use case handles BET, WIN, LOSS, REFUND, and ROLLBACK. Its PostgreSQL adapter atomically stores outcomes, balance changes, ledger entries, retry schedules, and outbox events under a wallet row lock. Durable idempotency returns saved results and original observed balances; changed payloads or new keys for existing external identities produce precise conflicts. Core concurrency acceptance now passes with three independent Bun processes, including 50 duplicate bets, competing bets, parallel wallets, restarts, and lost responses after commit. Wagering endpoints, reconciliation, inbox/outbox workers, metrics, and messaging crash-recovery acceptance remain unimplemented. The adapter stays unregistered until the next wagering HTTP step. Authentication is deferred.

The financial milestone follows [the version 1 processing contract](docs/PROCESSING_CONTRACT.md). Unit and real PostgreSQL tests cover normalization, atomic persistence, rollback, replay, uniqueness races, and [multi-process concurrency acceptance](tests/concurrency/README.md). The next step exposes wager submission and transaction lookups through HTTP; those endpoints are not implemented yet.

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

In another terminal, `bun run dev:worker` starts the worker scaffold.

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

This currently demonstrates process startup only; concurrency correctness will be tested once financial processing exists.

## Commands

| Command | Purpose |
|---|---|
| `bun run typecheck` | Strict TypeScript checking |
| `bun run test:unit` | Run domain tests |
| `bun run test:integration` | Run opt-in PostgreSQL schema tests |
| `bun run test:concurrency` | Run opt-in three-process PostgreSQL acceptance tests |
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
