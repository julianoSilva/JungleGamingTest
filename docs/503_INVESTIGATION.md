# Intermittent 503 investigation — 2026-12-02

The original eight ST-06 failures remain unresolved. Controlled connection-pool exhaustion reproduces their HTTP/log signature, making acquisition pressure a supported hypothesis; the original logs do not establish its exact cause.

## Evidence

The original test evidence is committed in `9de0ba5`. The follow-up [machine-readable observations](evidence/2026-12-02/503-investigation.json) preserve these experiments, raw-report hashes and representative pool/blocking samples:

| Experiment | Result |
| --- | --- |
| Original ST-01–06 sequence, full scale / concurrency 50 | All six passed |
| Two immediate ST-06 repeats | Both passed |
| ST-06 after 35 seconds idle | Passed |
| Deliberate seven-second wallet lock, 50 requests directed at one API | 28 HTTP 200; 22 HTTP 503, each correlated with a KnexTimeoutError |

Every API uses a pool minimum of 2, maximum of 10 and acquisition timeout of 5000 ms. Normal reproductions reached 10 used connections and 15 pending acquisitions without acquisition failures. In the deliberate overload, all 10 connections were occupied, up to 40 acquisitions waited, and the 22 failures occurred at approximately 5000 ms. PostgreSQL samples captured blocking relationships. Waiting for a pool connection happens before execution of the transaction's SQL; SQL lock timeouts and pool acquisition timeouts are separate failure paths.

After releasing the deliberate lock, replaying every one of the 50 requests with its original identity produced exactly 50 cent credits: final balance **100.50 BRL**, 51 transactions/ledger entries including opening, and 102 outbox events. Audits and publication drain passed. This verifies recovery in this controlled experiment, not a universal availability guarantee. Both isolated projects were cleaned up.

## Diagnostic change

KnexTimeoutError was already classified as transient and returned HTTP 503 STORAGE_UNAVAILABLE, but its missing SQLSTATE caused the safe logger to emit UNKNOWN_ERROR. It now emits the allowlisted **DATABASE_POOL_TIMEOUT** code without logging exception text, SQL or credentials. HTTP responses, transaction behavior, pool limits, retry limits and timeout budgets remain unchanged.

Validation: strict TypeScript and all 197 unit tests passed, including the new diagnostic-code/privacy assertion. The first sandboxed unit attempt timed out in the two existing bootstrap subprocess tests; the execution-enabled rerun passed without changing test timeouts. The complete system suite was not rerun for this logging-only production change. Controlled-experiment evidence predates the diagnostic-code change and therefore still contains UNKNOWN_ERROR.

## Repeat the investigation

With Docker running:

```powershell
bun scripts/investigate-503.ts
bun scripts/investigate-503.ts --controlled
```

Run sequentially. The first command runs the original prefix, repeated bursts and idle check; the second deliberately creates contention. Each uses its own disposable PostgreSQL/LocalStack/three-API/three-worker stack. Test-only API instrumentation observes acquisition failures and pool occupancy; production entry points are unchanged. Reports and full stack logs are written under `.stress/investigate-503-*`. These are diagnostic commands, not substitutes for stress acceptance; an `investigation_completed` status does not mean every phase passed. Inspect phase results and audit errors.

The next natural recurrence should be checked for DATABASE_POOL_TIMEOUT versus SQLSTATE 55P03/40001/40P01 and correlated with pool occupancy, database blockers and host scheduling pressure. Do not increase timeouts or weaken assertions based solely on a passing rerun. The separately established outbox backlog/query-plan problem is still open.
