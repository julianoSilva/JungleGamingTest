# Local MVP verification and sign-off

**Historical MVP report:** the results below describe the original pre-authentication milestone. Authentication and the container/test topology were subsequently implemented; use [current container verification](evidence/2026-12-02/container-auth-tests.json), [the test guide](TESTING.md) and [challenge review](CHALLENGE_REVIEW.md) for current delivery status. Original run results and accepted limits below are retained unchanged.

Verification date: **2026-12-01**. This report covers MVP-01 through MVP-12 under the agreed local/deferred-authentication scope. Authentication is the next separate AUTH phase; no token or permission enforcement is claimed.

**Outcome: local MVP accepted. All seven required delivery gaps are closed; next is AUTH-01 — authentication and authorization contract.**

## Revision and environment

The tested candidate is the **uncommitted working tree on `962ac71051aeb007b7cb17e6e1af6195bf5590be`**, including MVP-12.4 documentation, the behavior-neutral AppModule authentication-boundary comment and the acceptance-harness lease-recovery correction described below. This is not a claim that the HEAD commit alone contains those changes. After that correction, runtime inputs stayed fixed while the final runs executed; subsequent edits only record documentation/status.

The final candidate's 120 runtime/build/test/migration inputs were fingerprinted. Sorted relative paths and their SHA-256 hashes are recorded in `.runtime-acceptance/final-source.json`; the SHA-256 of that JSON entries array is `33dbeb871fba253415bdf601c357f91e0c7278aeb7cef6fa91c41a2a8f0c4142`. The fingerprint covers src/scripts/tests TypeScript, migration SQL, Compose/build files, package.json, bun.lock, tsconfig.json, .dockerignore and .env.example. Generated evidence and Markdown are excluded. Source identity is rechecked after execution.

| Component | Observed version |
| --- | --- |
| Host | Windows x64, PowerShell; Bun 1.4.5 |
| API/worker containers | Bun 1.4.5 |
| PostgreSQL | 17.12 |
| LocalStack | 4.14.0 |
| Docker engine / Compose | 29.10.1 / 5.8.1 |

The Dockerfile pins both Bun stages by digest and installs the committed lockfile with `--frozen-lockfile`. All Compose configurations pin PostgreSQL/LocalStack image digests. The demo confirms identical host/container lockfile SHA-256: `5c2e12370f363fdc3517309d54a21b96c4b689d038471cbc7aec0de7f99de7f3`.

## Final execution

| Command/check | Result |
| --- | --- |
| `bun install --frozen-lockfile` | Passed; no dependency/lockfile changes |
| `docker compose config --quiet` | Passed |
| `bun run test:system` with the settings below | Strict TypeScript passed; 398 tests in 25 files passed, zero failures/service-dependent skips; runner duration 146.84 seconds |
| `bun run test:runtime` | All ten scenarios passed in wager-acceptance-15ed13d2be93; three actual API and three actual worker entry points, crash recovery, external signals and final restart/ledger/event consistency |
| `bun run demo --no-cache` | Passed in final fresh project wager-demo-0276bdcc53b4; uncached frozen build/start, migration up/repeated-up/latest-down/up, queue provisioning/rerun, financial walkthrough, persisted pending reference across restart, 11 event envelopes, five transactions/five ledger entries, consistent final 85.00 BRL |
| Local documentation file links | Passed; original CHALLENGE.md unchanged |
| Source fingerprint and cleanup | Runtime inputs unchanged after execution; runtime/demo containers and disposable volumes removed; original development PostgreSQL/LocalStack remained healthy |

The system command uses:

```powershell
$env:TEST_DATABASE_URL = 'postgresql://wagering:wagering@127.0.0.1:5432/wagering'
$env:TEST_SQS_ENDPOINT = 'http://127.0.0.1:4566'
bun run test:system
bun run test:runtime
bun run demo --no-cache
```

System fixtures create disposable databases/queues. Runtime/demo commands create independent Compose projects with random localhost ports. They do not reset the development database or application queues. The original development PostgreSQL/LocalStack services are checked after cleanup.

## Mandatory concurrency and recovery evidence

The runtime command launches three actual `bun src/main.ts` containers and three actual `bun src/worker.ts` containers with distinct PIDs. It checks:

1. Fifty identical API wagers produce one debit and 49 saved replays.
2. Two 80 BRL bets against 100 BRL produce one processed result, one rejection and final 20 BRL.
3. Other wallets progress while one wallet is row-locked.
4. REFUND and ROLLBACK arriving before references resume their original transaction IDs; expiry publishes rejection.
5. At least two independent publisher IPs are observed sharing outbox work.
6. External SIGTERM stops all three idle workers and closes the metrics listener within configured grace.
7. Consumer SIGKILL after financial commit/before ACK causes natural original-message redelivery and replay, preserving financial rows and the inbox timestamp.
8. Publisher SIGKILL after broker acceptance/before SQL completion recovers an expired lease with the same event ID; a durable downstream fixture inbox applies its duplicate once.
9. External SIGTERM drains an observed in-flight financial transaction before exit.
10. API/worker restart preserves historical replay after later balance changes; all wallets reconcile with their ledgers and all four event types are received.

These complement the component suites' rollback/constraint, independent bigint-cent financial oracle, persistent identity conflicts, inbox/DLQ/receipt races, stale lease fencing, reference retries and observability failure tests. See [the test catalog](TESTING.md), [runtime details](RUNTIME_ACCEPTANCE.md) and [demo details](LOCAL_DEMO.md).

Final runtime evidence: all three idle workers exited with code 0; the measured fleet stop was 791 ms excluding the emulator long-poll allowance. The in-flight SIGTERM case also exited with code 0 after completing its delivery. After the final restart, historical replay was 80.00 BRL while current balance was 85.00 BRL. The received stream contained 67 deliveries for 66 distinct logical event IDs, including one duplicate; the durable fixture inbox retained one effect per ID. Every wallet/ledger invariant passed, and both runtime/demo reports recorded successful cleanup.

## Evidence and accepted limits

Generated evidence is retained locally and ignored by Git; a fresh clone regenerates it with the commands above:

- `.runtime-acceptance/final-source.json` — candidate source hashes.
- `.runtime-acceptance/final-system.log` — complete strict typecheck/system test output.
- `.runtime-acceptance/wager-acceptance-15ed13d2be93.json` and `.log` — final production-entry-point results, PIDs, versions and container logs.
- `.demo/wager-demo-0276bdcc53b4.json` and `.log` — final uncached build/setup/demo/restart/reconciliation results.
- `.demo/runbook-wager-demo-5f8b8e956c76.json` — MVP-12.4's 35-command host/container/HTTP/metrics/DLQ inspection/restart rehearsal; see [OPERATIONS.md](OPERATIONS.md).

Runtime fault controls are external to financial code. Reference expiry and publisher lease checks advance timestamps in the isolated database; transport deduplication IDs are randomized to expose duplicate stable event IDs. Consumer visibility redelivery uses its natural 30-second timeout. The harness allows cancelled LocalStack long polls to expire between controlled deliveries; that emulator allowance is separate from measured worker stop time.

The initial final-runtime run (`wager-acceptance-1d696abf0d42`) failed at event drain after successful consumer replay. A worker also owns a publisher; killing it can abandon a 60-second outbox lease, exceeding the harness's generic 20-second drain budget. The corrected scenario deliberately gates and records an active publisher claim before killing the same consumer, waits for aborted requests, and allows 75 seconds for natural outbox recovery. In the final candidate this scenario passed in 61.411 seconds overall, preserving inbox/financial state and recovering the observed claim without editing its timestamp. This is an acceptance-harness timing correction, not a financial runtime fix or a removed assertion. The original failed run and its successful cleanup are retained; it is not counted as a passing run. The initial system run (398 tests) and uncached demo also passed before the correction; final evidence above uses the corrected candidate.

This is local functional/concurrency/recovery acceptance, not a load/throughput benchmark or production deployment certification. LocalStack is ephemeral; restarting API/worker preserves the running broker, while recreating it loses queue/message state and does not reconstruct already-published events. Events are at least once and may be out of order; production consumers need durable deduplication. Metrics/logs are best effort and process-local observations reset. BRL-only requests, per-reference/per-reversal-kind uniqueness, no partial reversals/rollback-of-rollback and the reserved proven-permanent FAILED policy remain the documented interpretations. Cloud IAM, production credentials and the self-hosted Keycloak phase remain outside this sign-off.

The [requirements checklist](ACCEPTANCE_CHECKLIST.md) and [task backlog](../TASKS.md) track final gap closure and the next AUTH-01 contract task.
