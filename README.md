# Distributed Wagering Processor

Backend scaffold for the [original challenge](CHALLENGE.md). The original document is preserved verbatim for reference.

## Status

Implemented: project structure, NestJS bootstrap, API/worker entry points, environment validation, health endpoints, local infrastructure, queue setup, and reversible migration runner.

Not implemented yet: wallets, transaction processing, financial schema, Money, inbox/outbox workers, metrics, and automated acceptance tests. The worker currently starts an empty application context and does not consume messages. This scaffold does not yet provide financial guarantees.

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
| `bun test` | Run tests once added |
| `bun run db:migrate` | Apply pending SQL migrations |
| `bun run db:rollback` | Revert the most recent migration |
| `bun run infra:down` | Stop local infrastructure, retaining database volume |

After the first successful install, commit the generated `bun.lock` and switch container installs to `bun install --frozen-lockfile` for reproducibility.

See [ARCHITECTURE.md](ARCHITECTURE.md) for boundaries and [TASKS.md](TASKS.md) for the implementation backlog.
