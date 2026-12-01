# Test index

Start with the [test guide](../docs/TESTING.md): commands, prerequisites, file-by-file coverage, expected results and failure diagnosis.

| Directory | Purpose |
| --- | --- |
| [unit](unit/README.md) | Fast domain, decision and contract checks without external services |
| [integration](integration/README.md) | PostgreSQL schema, use cases, HTTP, reference recovery and reconciliation |
| [concurrency](concurrency/README.md) | Actual three-process financial locking/idempotency acceptance |
| [recovery](recovery/README.md) | LocalStack recovery, publishers, worker lifecycle and operational observability |

Use `bun run test:system` from the repository root for complete verification. Set TEST_DATABASE_URL and TEST_SQS_ENDPOINT as shown in the guide; a plain `bun test` run can skip service-dependent suites.
