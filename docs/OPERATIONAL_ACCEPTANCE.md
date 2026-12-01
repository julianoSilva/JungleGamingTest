# MVP-11.5 operational integration verification

The tests exercise real local PostgreSQL and LocalStack through bounded fault-injection proxies with isolated API/worker child processes. The runtime defects found in the initial test-only work are fixed; combined verification now covers nine scenarios.

## Targeted run

Run on 2026-12-01 against real local PostgreSQL and LocalStack, using disposable databases/queues and isolated API/worker child processes:

```powershell
$env:TEST_DATABASE_URL = 'postgresql://wagering:wagering@127.0.0.1:5432/wagering'
$env:TEST_SQS_ENDPOINT = 'http://127.0.0.1:4566'
bun test tests/recovery/operational-integration.test.ts
```

Targeted result: **9 passed, 0 failed**, 253 assertions. Final verification with the same environment and `bun run test:system` passed strict TypeScript checking and **393 tests across 24 files**, with 0 failures and 4,720 assertions. Compose configuration validation and git diff whitespace checks also pass. MVP-11 is complete; MVP-12 remains separate delivery acceptance.

| Scenario | Result |
| --- | --- |
| Contended duplicate wagers: reconciliation, committed/replayed logs, lock conflicts, metrics and readiness agree | Pass |
| Broker outage: HTTP commits remain consistent, backlog/retries are visible, publication and queue replay recover | Pass |
| Idle database connection loss: API remains alive, readiness/scrape fail safely, dependency recovers with JSON-safe diagnostics | Pass |
| Worker database loss: process/listener survive, queued work resumes and reconciliation remains consistent after recovery | Pass |
| Stalled SQS checks: liveness performs no dependency I/O and readiness returns bounded 503 | Pass: response inside 4.5 seconds, before the 5.5-second watchdog |
| Shared worker SQS client: short per-request deadline rejects and client recovers with the broker | Pass |
| Deliberate discrepancy: response, warning and metric agree without changing readiness or repairing state | Pass |
| Missing configured events queue: readiness fails although input and DLQ exist | Pass |
| Simultaneous primary/fallback log failures, metric-update failures and exporter outage: commit, audit, publication and inbox completion remain correct | Pass |

## Defects found and fixed

1. Readiness and metrics pg Pool instances now handle idle-client error events with safe dependency logs. Broken idle clients are evicted and later queries reconnect; the API and worker survive the outage.
2. Readiness and the shared SQS client enable throwOnRequestTimeout. SDK requestTimeout was warning-only without that setting. Deadlines are per SDK attempt: readiness uses one attempt; the shared client uses two. The shared 25-second deadline accommodates 20-second receive polling; control operations retain their five-second overrides and the runtime retains its separate shutdown bounds.
3. ORM/Knex diagnostic callbacks now use safe structured logging. Recovery previously emitted plain-text connection warnings; raw library messages, SQL and connection details are no longer serialized. Financial processing rules are unchanged.

The tests leave these failures visible; they are not skipped, marked expected failures, or hidden behind mocks. Database faults use a bounded TCP proxy, broker faults use a local HTTP proxy, and healthy traffic reaches the real containers. API failures occur in child processes so an unhandled application error cannot terminate the parent test runner.

The database proxy has a fixed upstream address and a 64-connection cap. An initial fixture routing error was corrected before the recorded targeted run; its failures are excluded from application findings. Cleanup closes child processes/proxy sockets and deletes only disposable fixture databases/queues. It does not stop the user's PostgreSQL or LocalStack services or alter system networking settings.

## Local diagnosis runbook

Check GET /health/live first, then GET /health/ready. Liveness performs no dependency calls. Readiness checks PostgreSQL and all three configured SQS queues in parallel and returns sanitized dependency booleans on failure. A rejected wager, backlog or observed reconciliation discrepancy does not itself make healthy dependencies unready.

```powershell
Invoke-RestMethod http://localhost:3000/health/live
Invoke-RestMethod http://localhost:3000/health/ready
$text = (Invoke-WebRequest http://localhost:3000/metrics).Content
$text -split "`n" | Select-String 'wagering_(outbox_|reference_|retries_|lock_conflicts_|duplicates_)'
docker compose port worker 3001
```

Inspect API and worker exporters separately. For a broker outage, expect readiness's sqs check false, rising outbox_pending/oldest_age and worker outbox retries/send errors. Follow outbox_publish_failed and retry_scheduled by correlationId/eventId; after recovery, expect outbox_published and backlog returning to zero. A send with unknown confirmation may have happened: recovery reuses its event ID, and durable inbox/outbox state is authoritative.

For wallet contention, correlate lock_conflicts_total and SQL retries with retry_scheduled logs. Distinguish wager_committed from wager_replayed and sqs_acknowledged. Delivery/retry counts are not counts of financial effects. Reconciliation must remain consistent throughout and after contention.

For a discrepancy, POST /wallets/:walletId/reconciliation returns exact balances and signed difference, while logs contain wallet/correlation IDs, consistency and entry count without monetary amounts. The metric counts observed checks, not distinct wallets. Inspect ledger/database safeguards; reconciliation intentionally makes no repair.

For example, filter local JSON logs using a known correlation ID:

```powershell
$correlationId = 'broker-outage-operation'
docker compose logs --no-log-prefix api worker |
  Where-Object { $_ -match '^\{' } |
  ForEach-Object { $_ | ConvertFrom-Json } |
  Where-Object { $_.correlationId -eq $correlationId }
```

Idle connection diagnostics use readiness_pool, metrics_pool or orm_pool stages and may have null request identities. A failed scrape returns 503 instead of stale/zero gauges; an exporter failure alone does not require retrying a committed financial request. Restore dependencies and retry with the same original operation identity if its result is uncertain.

## Restart and multi-instance scope

Counters/histograms belong to each process and reset on restart. Durable current-status/backlog gauges reconstruct from a single PostgreSQL snapshot on every successful scrape. Scrape every process and sum counter rates; select one target or max across equivalent database gauges rather than summing replicated global state. Death between commit and instrumentation may omit logs/observations; ledger, saved results, inbox/outbox and reconciliation remain authoritative. See [METRICS.md](METRICS.md) and [LOGGING.md](LOGGING.md).

MVP-12.2/MVP-12.3 subsequently verified production entry-point containers, actual shutdown signals and the clean-environment demonstration; see [RUNTIME_ACCEPTANCE.md](RUNTIME_ACCEPTANCE.md) and [LOCAL_DEMO.md](LOCAL_DEMO.md). The current [operations runbook](OPERATIONS.md) collects lifecycle and DLQ procedures. Final local acceptance is recorded in [MVP_SIGNOFF.md](MVP_SIGNOFF.md). Keycloak starts after MVP-12.
