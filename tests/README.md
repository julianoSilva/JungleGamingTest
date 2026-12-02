# Test index

Start with the [test guide](../docs/TESTING.md): commands, prerequisites, file-by-file coverage, expected results and failure diagnosis.

| Directory | Purpose |
| --- | --- |
| [unit](unit/README.md) | Fast domain, decision and contract checks without external services |
| [integration](integration/README.md) | PostgreSQL schema, use cases, HTTP, reference recovery and reconciliation |
| [concurrency](concurrency/README.md) | Actual three-process financial locking/idempotency acceptance |
| [recovery](recovery/README.md) | LocalStack recovery, publishers, worker lifecycle and operational observability |

Use `bun run test:system` from the repository root for complete verification. The command creates isolated container services automatically and requires component, real-Keycloak runtime and focused authentication stages. No TEST_* settings are needed. For advanced host-only components, use `test:components` with local TEST_* settings; plain `bun test` can skip service-dependent suites.
