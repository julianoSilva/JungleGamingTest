# Distributed Wagering Processor

Backend scaffold for the [original challenge](CHALLENGE.md). The original document is preserved verbatim for reference.

## Status

Implemented: project structure, NestJS bootstrap, API/worker entry points, environment validation, health endpoints, local infrastructure, queue setup, reversible migrations, core domain models, five MikroORM entity mappings, and financial schema constraints.

Not implemented yet: wallet/transaction application use cases and endpoints, persistent replay processing, inbox/outbox workers, metrics, and concurrent/crash-recovery acceptance tests. The API currently exposes health endpoints only. Models and database checks are tested, but end-to-end financial processing is not implemented. Authentication is deferred.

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

See [ARCHITECTURE.md](ARCHITECTURE.md) for boundaries and [TASKS.md](TASKS.md) for the implementation backlog.
