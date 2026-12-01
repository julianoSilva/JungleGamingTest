# Multi-process concurrency acceptance

Run with PostgreSQL healthy and TEST_DATABASE_URL pointing to a role that can create/drop a disposable database:

```powershell
$env:TEST_DATABASE_URL = 'postgresql://wagering:wagering@localhost:5432/wagering'
bun run test:concurrency
Remove-Item Env:TEST_DATABASE_URL
```

The parent creates a random `wager_test_*` database and three independent Bun subprocesses. Each child loads the actual domain, shared use case, MikroORM mappings, and PostgreSQL adapter, with its own connection pool. The one-connection pool per child makes its database backend observable; this is a correctness suite, not a throughput benchmark. Workloads are submitted with Promise.all inside each child after an IPC prepare/release barrier. Nothing financial is mocked.

For contention scenarios the parent temporarily holds the wallet row(s), releases all three prepared children, and observes all three PostgreSQL backend PIDs waiting for locks before releasing the holder. Monitoring refreshes PostgreSQL's statistics snapshot within the holding transaction. A separate test proves two independent wallets finish while the third wallet remains blocked, rather than inferring parallelism from final balances alone.

## Acceptance scenarios

1. Fifty identical bets submitted across three processes: one original response, 49 saved replays, one debit, one transaction, and one set of wager outbox events.
2. Two 80.00 BRL bets against 100.00 BRL: one PROCESSED, one REJECTED for insufficient funds, final balance 20.00 BRL, and exactly one debit. A zero-value LOSS keeps the third process active without changing money.
3. Thirty distinct one-real bets across three independent wallets: no lost updates, each wallet ends at 90.00 BRL with version 11.
4. One locked wallet does not block progress by the other two processes/wallets.
5. Three changed payloads sharing one key: one processed operation and two IDEMPOTENCY_CONFLICT results, with one debit.
6. Stop/restart all three processes after subsequent wallet activity: replay returns the original observed balance and adds no rows/events.
7. Kill one child after SQL commit but before it returns its outcome, replace it, then replay through all three processes: the saved result remains authoritative with no duplicate effects.

After every scenario, audit every wallet in the isolated database against its complete ledger and verify exactly one ledger entry per processed financial transaction, none for LOSS/nonprocessed transactions. Tests check actual process/backend PID uniqueness and close or kill every child before dropping only the disposable database.

These tests passed on Windows x64 using Bun 1.4.5 and the Compose PostgreSQL 17 service. They make no load/latency claim. The recovery suite (`bun run test:sqs`) also verifies actual SQS commit-before-ack redelivery, concurrent publishers, and automatic out-of-order reference recovery. This suite's lost-response checkpoint is not itself a broker acknowledgement test. See the [complete test guide](../../docs/TESTING.md) for the other suites and full-system command.
