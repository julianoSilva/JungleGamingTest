# Runtime and multi-instance acceptance

Clients use real Keycloak-issued provider/monitor and hosted-PKCE operator identities through the production guards, with explicit trusted wallet grants. No fixture JWKS or automatic grant trigger is installed. Credentials are cached/renewed in memory without entering reports. See [container testing](CONTAINER_TESTING.md) and [resource authorization](RESOURCE_AUTHORIZATION.md).

Run `bun run test:runtime` from the repository root with Bun dependencies installed and Docker Desktop running with Linux containers. No additional environment variables or manual services are required. The first run downloads images and builds the application; allow several minutes.

This command is a required stage of `test:system` and remains independently runnable for diagnosis. It is outside ordinary `bun test` discovery.

## Isolation and evidence

The runner creates a randomly named `wager-acceptance-<12 hex digits>` Compose project using [compose.yaml](../tests/runtime/compose.yaml), with fresh PostgreSQL, LocalStack and Keycloak services, randomly assigned localhost ports, three APIs and three workers. It executes the actual migration/queue setup scripts and production `src/main.ts` / `src/worker.ts` entry points. It does not use the development database, queue endpoints, ports or volumes.

Each run writes `.runtime-acceptance/<project>.json` and `<project>.log`. The JSON records actual Docker, Compose, Bun and PostgreSQL versions, container commands/PIDs, scenario outcomes and cleanup status. These generated files are ignored by Git. The runner removes only its generated project's containers/network/volume, including after a failed scenario. If forcibly interrupted, inspect the recorded project name and remove that project explicitly using `ACCEPTANCE_PROJECT=<name>` and the acceptance Compose file; never run a development database reset to clean acceptance resources.

## Scenarios

1. Fifty identical bets distributed across three APIs: one debit and 49 saved replays.
2. Real-Keycloak anonymous/caller denials and provider isolation on every API instance: shared balance access never exposes foreign transaction lookups or global-key replay; denied traffic creates no financial effects.
3. Two competing 80 BRL bets against 100 BRL: one processed, one rejected, final balance 20 BRL.
4. Independent wallets continue while another wallet's row is locked.
5. Out-of-order REFUND and ROLLBACK resume their original transaction identities; missing references expire and publish rejection events.
6. At least two independent worker publishers share committed outbox work, observed at the broker boundary.
7. External Docker stop delivers SIGTERM to all three idle production workers; lifecycle hooks complete, processes exit within grace and the exporter closes.
8. Kill a consumer after financial commit but before ACK while its publisher also holds an observed outbox claim; a replacement receives the original message after natural visibility expiry, replays its result, and preserves inbox timestamp and financial rows. Publication is allowed to recover through the natural 60-second lease expiry.
9. Kill a publisher after confirmed broker send but before publication bookkeeping; another worker recovers the lease and republishes the same event identity. A persistent test consumer inbox applies that event once.
10. External SIGTERM while a financial transaction waits on a wallet lock; release the lock and verify the worker drains and acknowledges the committed transaction.
11. Restart APIs and workers, verify historical replay after a newer balance change, collect all four integration event types and audit every wallet/ledger.

The acceptance-only SQS proxy holds ACK/send responses to expose crash boundaries. It forwards requests to real LocalStack; financial processing and publication use production code. For lease recovery and reference expiry, the runner advances timestamps in its own isolated database rather than waiting a minute or 24 hours. For duplicate event delivery, it changes only the broker transport deduplication ID to model expiry of FIFO's deduplication window; the committed event ID and envelope remain unchanged. Consumer redelivery uses the actual 30-second visibility timeout.

After stopping a worker fleet, the harness allows cancelled LocalStack long polls to expire before sending a new controlled message. This emulator allowance is separate from the application's shutdown grace.

One production worker hosts both consumption and publication. Killing it can abandon an outbox lease even when the checkpoint targets consumer ACK. That scenario gates both requests and records the abandoned claim before killing the process, then permits a 75-second event-drain window for natural lease recovery. A generic 20-second drain is shorter than the production 60-second lease and can incorrectly fail healthy recovery. Financial/identity/envelope assertions remain unchanged; the consumer visibility timeout and abandoned outbox lease expire naturally without SQL timestamp edits in this scenario. Failed runtime runs retain pending-outbox scheduling diagnostics before cleanup.

These checks establish local process/container recovery, not cloud IAM, production load capacity or broker replacement durability. Frozen container dependencies and the repeatable demonstration are covered by [MVP-12.3](LOCAL_DEMO.md). The shared isolated Docker helper lives in scripts/lib/isolated-docker-project.ts.

## Recorded verification

On 2026-12-01, the MVP-12.2 working tree passed all ten scenarios with Docker 29.10.1, Compose 5.8.1, Bun 1.4.5, PostgreSQL 17.12 and LocalStack 4.14.0. The final successful run was `wager-acceptance-ea765c3d1e97`; its generated JSON/log evidence remains in `.runtime-acceptance/`, and cleanup completed. All three idle workers exited with code 0; the measured fleet stop took 660 ms, excluding the emulator long-poll allowance. The complete component regression suite also passed: 397 tests in 25 files, zero failures/skips, plus strict TypeScript checking.

Early harness runs failed at the ACK checkpoint because cancelled LocalStack long polls could still consume the next controlled delivery. The runner now waits for those broker-side polls to expire. This required no financial application changes. Final verification should rerun both commands after subsequent delivery changes; these results do not close MVP-12.3 through MVP-12.5.

During MVP-12.3, all ten scenarios passed again in `wager-acceptance-5bd053bd2d2d` after pinning image digests, freezing dependencies and sharing the isolated-project helper. Cleanup completed. The component regression baseline is now 398 passing tests in 25 files; the two fresh demo runs are recorded in [LOCAL_DEMO.md](LOCAL_DEMO.md). Final local acceptance is recorded in [MVP_SIGNOFF.md](MVP_SIGNOFF.md).

MVP-12.5's final corrected candidate passed all ten scenarios in `wager-acceptance-15ed13d2be93`, including the deliberately co-abandoned consumer/publisher lease and its natural recovery. The earlier final run's outbox-drain timeout, correction, exact source fingerprint, system/demo reruns, final restart consistency and cleanup are recorded transparently in [MVP_SIGNOFF.md](MVP_SIGNOFF.md).
