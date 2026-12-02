# Reproducible local demonstration

The demo uses real Keycloak-issued provider/monitor tokens and hosted S256 PKCE operator logins through the production API guards. It invokes the actual setup/token/grant CLI scripts, requires explicit wallet grants and verifies operator permissions and provider isolation. No signed fixture identity or automatic test grant is installed. For the manual fresh-clone workflow, credentials, authenticated PowerShell requests and configuration/reset procedures, see [secured local setup](LOCAL_AUTH_SETUP.md).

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

The command creates a fresh `wager-demo-<12 hex digits>` Docker Compose project with PostgreSQL, LocalStack, Keycloak, the actual Nest API and the actual worker. All published ports are assigned dynamically on localhost. Random demo credentials stay in memory and process/container environment, outside reports and token files. The production issuer remains `http://localhost:8080/realms/wagering`; the container API fetches real keys over its private Keycloak endpoint. Host CLI calls use the discovered random transport port.

1. Build the application with Bun 1.4.5 and `bun install --frozen-lockfile`.
2. Create the separate Keycloak database, invoke `auth-setup.ts` twice and acquire real tokens for manager, viewer, both providers and monitor. Operator logins automate the hosted form with demo credentials; the manual CLI still uses the user's browser and PKCE, with no application password grant.
3. Verify an empty application database, apply migrations, repeat `up` without changing migration metadata, revert the latest migration, and apply it again. This rollback happens before any demo financial data is created.
4. Run queue provisioning twice. Verify all three FIFO queues, stable queue URLs/creation metadata, visibility/long-poll settings, DLQ retention and redrive policy.
5. Start the API and worker, check readiness/metrics, and verify the container has the same lockfile SHA-256 as the host.
6. The real manager creates a wallet with **100.00 BRL**. Provider A initially has no access. Grant it explicitly; BET **20.00** produces **80.00**; identical replay creates no extra financial/event rows.
7. Verify viewer/provider funding denials, provider ledger denial, manager wager denial, monitor-only API metrics and anonymous denial. Grant B a shared balance read, verify both foreign transaction routes and saved global-key replay remain inaccessible, then revoke B. Financial/inbox/outbox business state stays unchanged by denials.
8. Submit a REFUND **10.00** before its reference exists. Observe `PENDING_REFERENCE` and receive its committed integration event from LocalStack.
9. Restart API/worker and recreate the Keycloak container while preserving PostgreSQL and the running broker. Reacquire all five real caller tokens without realm reprovisioning. Verify identities, A's grant, B's revocation, saved replay and pending transaction survive.
10. Submit the referenced BET **10.00**, producing **70.00**. The real reference worker resumes the original REFUND transaction, restoring **80.00**.
11. WIN **5.00** produces **85.00**. Replaying the first BET still returns its historical **80.00** result, with no new rows.
12. Receive and compare all **11** committed event envelopes, verify five transactions/five ledger entries, and reconcile the final wallet at **85.00 BRL**.

The demo uses application HTTP commands for financial changes. Its direct database checks inspect migration bookkeeping, persistence and row cardinality; it never edits balances, retry deadlines or outbox leases. After the reference commits, recovery waits for the persisted `next_attempt_at` plus a bounded ten-second polling allowance. A slow Keycloak recreation can legitimately advance exponential reference backoff, up to the production five-minute maximum. The demo observes that schedule and records the wait/attempt count. It uses the broker directly, without the acceptance fault proxy.

## Reruns, evidence and cleanup

Every invocation uses a new project, volume, real realm/accounts, random credentials and random localhost ports. Run the command again to reproduce the scenario without conflicts or affecting previous development data. Tokens are reacquired in memory before expiry and after identity-service recreation.

The terminal prints each checked step and its result. `.demo/<project>.json` records the project and disposable financial IDs, dynamically assigned endpoints, actual versions, lockfile hash, step results, received integration events and cleanup status. It retains no bearer tokens, passwords or client secrets. `.demo/<project>.log` contains container logs. These generated files are ignored by Git and excluded from Docker builds. Reported endpoints exist only until cleanup.

The runner stops/removes its generated containers, network and PostgreSQL volume on success or failure; it does not touch the ordinary `junglegamingtest` project or its volumes/queues. Downloaded images/build cache remain available for later runs. If the host process is forcibly terminated before cleanup, use the exact project name from the report:

```powershell
# Replace the example with the exact generated name in your report.
$env:ISOLATED_PROJECT = 'wager-demo-012345abcdef'
docker compose -p $env:ISOLATED_PROJECT -f scripts/demo/compose.yaml down --volumes --remove-orphans
Remove-Item Env:ISOLATED_PROJECT
```

## Runtime and queue persistence scope

The Dockerfile pins both Bun stages by version and image digest. The regular, demo and runtime-acceptance Compose files pin PostgreSQL and LocalStack image digests too. Dependencies come from the committed `bun.lock`; Docker copies the lockfile before installing and refuses resolution changes. Update these pins deliberately and rerun the demo/system/runtime checks when upgrading.

PostgreSQL uses a named volume for the application and separate Keycloak database. The demo proves application restart and Keycloak container recreation with database state preserved, then deliberately deletes its disposable volume during cleanup. Ordinary `docker compose down` retains the regular development PostgreSQL volume; `--volumes` deletes both financial and identity data.

LocalStack queue/message state is **ephemeral**: no LocalStack persistence volume or persistence mode is configured. The supported restart demonstration restarts API/worker processes while the same PostgreSQL and broker containers stay alive. Recreating LocalStack creates a new broker state; rerun queue provisioning before restarting applications. Previously published messages are not reconstructed automatically from already-marked outbox rows. The demo recreates both database and broker together on each fresh run; it does not claim broker-replacement durability or cloud IAM coverage.

See [runtime acceptance](RUNTIME_ACCEPTANCE.md) for multi-instance/crash/signal scenarios and [the test guide](TESTING.md) for component regression commands. Documentation/runbook and final local acceptance are complete; see [MVP_SIGNOFF.md](MVP_SIGNOFF.md).

## AUTH-08 verification

On 2026-12-02, the AUTH-08 working tree on `cf05088` passed strict TypeScript and both final modes in separate fresh projects:

| Command | Result |
| --- | --- |
| `bun run demo` | 11 checked steps passed in `wager-demo-8a9b6a108a85`; cleaned up |
| `bun run demo --no-cache` | Uncached frozen-dependency build and all 11 steps passed in `wager-demo-e2ac90a2b10c`; cleaned up |

Both used actual setup/token/grant CLIs, real hosted PKCE and Keycloak JWKS, explicit grants, provider isolation and operator permissions. Keycloak recreation retained all five identities without realm reprovisioning; A's grant and B's revocation survived, as did pending work and saved replay. Both reconciled at 85.00 BRL with five ledger rows/five transactions and eleven received committed events. [Evidence](evidence/2026-12-02/auth08-local-demonstration.json) includes source/report hashes and the corrected initial fixed-deadline failure. The prior AUTH-07 full-system baseline remains 502 discovered tests plus 20 real-Keycloak checks; that suite was not repeated for this demo/documentation-only change.

## Historical verification before AUTH-08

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
