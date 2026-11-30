Run `bun run test:integration` with TEST_DATABASE_URL set to the local PostgreSQL connection string. The supplied role needs CREATE DATABASE permission. Tests create a randomly named disposable database, apply migrations, check schema constraints and MikroORM mappings, then remove only that database. The application database is not reset.

Currently covered: opening/ledger consistency, exact decimal storage, wallet uniqueness/version rules, immutable ledger, transaction uniqueness and terminal states, reversal constraints, inbox deduplication, rollback across transaction/inbox/outbox records, and reversible migrations.

Still required: real SQS inbox redelivery, use-case atomicity across all financial records, concurrent publishers, retry/DLQ, and restart recovery. Database tests are skipped unless TEST_DATABASE_URL is explicitly set.
