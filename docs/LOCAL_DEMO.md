# Reproducible local demonstration

AUTH-04 demo requests now carry signed fixture access tokens through the normal API guard, using a private JWKS service in the disposable stack. This financial demo does not provision real Keycloak accounts; `test:auth:http` verifies real Keycloak token validation separately, and the complete secured demonstration remains AUTH-08. The migration lifecycle check compares the actual schema across latest rollback/reapplication, including index-only migrations. See [JWT_AUTHENTICATION.md](JWT_AUTHENTICATION.md).

Install Bun **1.4.5**, run `bun install --frozen-lockfile` from the repository root, and start Docker Desktop with Linux containers. No cloud account, manual SQL, `.env` edits or pre-existing application services are needed for this demo.

```powershell
bun run demo
```

To verify a build without cached application/dependency layers:

```powershell
bun run demo --no-cache
```

Both commands run the same demonstration and return a nonzero exit code if a check fails. The first run may take several minutes to download/build images. `--no-cache` also requests a fresh build of every application layer; both modes use the frozen lockfile.

## What the command demonstrates

The command creates a fresh `wager-demo-<12 hex digits>` Docker Compose project with PostgreSQL, LocalStack, the actual Nest API and the actual worker. All published ports are assigned dynamically on localhost. The setup container runs the real CLI scripts against this project's database and queues.

1. Build the application with Bun 1.4.5 and `bun install --frozen-lockfile`.
2. Verify an empty database, apply migrations, repeat `up` without changing migration metadata, revert the latest migration, and apply it again. This rollback happens before any demo financial data is created.
3. Run queue provisioning twice. Verify all three FIFO queues, stable queue URLs/creation metadata, visibility/long-poll settings, DLQ retention and redrive policy.
4. Start the API and worker, check readiness/metrics, and verify the container has the same lockfile SHA-256 as the host.
5. Create a wallet with **100.00 BRL**. BET **20.00** produces **80.00**; an identical replay returns the saved result without new financial/event rows.
6. Submit a REFUND **10.00** before its reference exists. Observe `PENDING_REFERENCE` and receive its committed integration event from LocalStack.
7. Restart the API and worker. Verify wallet/ledger/transaction/event state and the original pending transaction survive. PostgreSQL and LocalStack remain running during this restart.
8. Submit the referenced BET **10.00**, producing **70.00**. The real reference worker resumes the original REFUND transaction, restoring **80.00**.
9. WIN **5.00** produces **85.00**. Replaying the first BET still returns its historical **80.00** result, with no new rows.
10. Receive and compare all **11** committed event envelopes, verify five transactions/five ledger entries, and reconcile the final wallet at **85.00 BRL**.

The demo uses application HTTP commands for financial changes. Its direct database checks inspect migration bookkeeping, persistence and row cardinality; it never edits balances, retry deadlines or outbox leases. It uses the broker directly, without the acceptance fault proxy.

## Reruns, evidence and cleanup

Every invocation uses a new project, volume, fixture identities and random localhost ports. Run the command again to reproduce the scenario without conflicts or affecting previous development data.

The terminal prints each checked step and its result. `.demo/<project>.json` records project/fixture IDs, dynamically assigned endpoints, actual versions, lockfile hash, step results, received integration events and cleanup status. `.demo/<project>.log` contains container logs. These generated files are ignored by Git and excluded from Docker builds. Reported endpoints exist only until cleanup.

The runner stops/removes its generated containers, network and PostgreSQL volume on success or failure; it does not touch the ordinary `junglegamingtest` project or its volumes/queues. Downloaded images/build cache remain available for later runs. If the host process is forcibly terminated before cleanup, use the exact project name from the report:

```powershell
# Replace the example with the exact generated name in your report.
$env:ISOLATED_PROJECT = 'wager-demo-012345abcdef'
docker compose -p $env:ISOLATED_PROJECT -f scripts/demo/compose.yaml down --volumes --remove-orphans
Remove-Item Env:ISOLATED_PROJECT
```

## Runtime and queue persistence scope

The Dockerfile pins both Bun stages by version and image digest. The regular, demo and runtime-acceptance Compose files pin PostgreSQL and LocalStack image digests too. Dependencies come from the committed `bun.lock`; Docker copies the lockfile before installing and refuses resolution changes. Update these pins deliberately and rerun the demo/system/runtime checks when upgrading.

PostgreSQL uses a named volume. The demo proves application restart with database state preserved, then deliberately deletes its disposable volume during cleanup. Ordinary `docker compose down` retains the regular development PostgreSQL volume; `--volumes` deletes it.

LocalStack queue/message state is **ephemeral**: no LocalStack persistence volume or persistence mode is configured. The supported restart demonstration restarts API/worker processes while the same PostgreSQL and broker containers stay alive. Recreating LocalStack creates a new broker state; rerun queue provisioning before restarting applications. Previously published messages are not reconstructed automatically from already-marked outbox rows. The demo recreates both database and broker together on each fresh run; it does not claim broker-replacement durability or cloud IAM coverage.

See [runtime acceptance](RUNTIME_ACCEPTANCE.md) for multi-instance/crash/signal scenarios and [the test guide](TESTING.md) for component regression commands. Documentation/runbook and final local acceptance are complete; see [MVP_SIGNOFF.md](MVP_SIGNOFF.md).

## Recorded verification

The uncommitted MVP-12.3 working tree passed these commands on 2026-12-01:

| Command | Observed result |
| --- | --- |
| `bun install --frozen-lockfile` | Passed with no lockfile changes |
| `bun run demo --no-cache` | Passed in fresh project `wager-demo-74acd91376ea`; all migration/queue/financial/restart/event/reconciliation checks passed; cleaned up |
| `bun run demo` | Passed again in fresh project `wager-demo-c8591148d9c7`; cleaned up |
| `bun run test:system` with both TEST_* settings | Strict type checking passed; 398 tests passed in 25 files, zero failures/skips; 131.18 seconds for the test runner |
| `bun run test:runtime` | All ten multi-instance/crash/signal scenarios passed with pinned images and frozen dependencies in `wager-acceptance-5bd053bd2d2d`; cleaned up |
| `docker compose config --quiet` | Regular development Compose configuration validated; existing PostgreSQL/LocalStack remained healthy; no demo/acceptance containers left |

Observed versions: Bun 1.4.5, PostgreSQL 17.12, LocalStack 4.14.0, Docker 29.10.1 and Compose 5.8.1. Host/container `bun.lock` SHA-256 matched: `5c2e12370f363fdc3517309d54a21b96c4b689d038471cbc7aec0de7f99de7f3`. Generated JSON/log reports are retained locally under `.demo/`; rerunning produces new names and evidence.
