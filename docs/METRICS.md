# Metrics and export

MVP-11.4 implements the metric names, labels, units, and counting rules in [OBSERVABILITY_CONTRACT.md](OBSERVABILITY_CONTRACT.md). Instrumentation uses the maintained `@prometheus-io/client` library with a process-local registry. A Prometheus server or dashboard is optional; the exporters work with a browser, curl, or PowerShell.

## Endpoints

| Process | Endpoint | Configuration |
| --- | --- | --- |
| API | GET http://localhost:3000/metrics | Existing PORT |
| Worker | GET http://localhost:3001/metrics | WORKER_METRICS_PORT, default 3001 |

For local Bun workers, choose a different WORKER_METRICS_PORT for each process. Port 0 requests an ephemeral port for isolated tests. The worker listener serves only GET /metrics and closes during bounded shutdown; it is independent of the API listener. The API and workers each export only their own in-memory observations.

Compose maps worker port 3001 to an automatically assigned localhost port so replicas can coexist. Discover it with `docker compose port worker 3001` (use `--index` for a replica), then request /metrics at that private address. The worker exporter remains network-restricted. The API exporter requires a valid `wagering-monitor` access token with `metrics:read`; obtain it with `bun run auth:token wagering-monitor` and send the bearer header. See [resource authorization](RESOURCE_AUTHORIZATION.md).

```powershell
Invoke-WebRequest http://localhost:3000/metrics | Select-Object -ExpandProperty Content
Invoke-WebRequest http://localhost:3001/metrics | Select-Object -ExpandProperty Content
```

Successful scrapes return Prometheus text with HTTP 200. A failed durable-state read returns a sanitized HTTP 503 error instead of stale samples, misleading zero gauges, or partial output. Health and scrape requests do not count as wagers, retries, or reconciliation attempts.

## Observations versus durable state

Counters and histograms reset when their process restarts. Updates occur after financial commits, confirmed transport actions, or actual retry starts as appropriate. An identical replay increments duplicates and the replay duration histogram, never another committed outcome. Pending acceptance and later reference completion are two status transitions of one transaction; use current-state gauges when counting distinct persisted transactions.

| Metric group | How to interpret it |
| --- | --- |
| transaction_outcomes_total | Newly committed statuses, labelled by source/kind/status; includes funded OPENING but excludes zero-funded creation |
| duplicates_total | Exactly one layer per replay: completed inbox replay takes precedence over transaction replay |
| retries_total | Started SQL retry or confirmed/committed SQS/reference/outbox schedule; excludes initial reference scheduling |
| lock_conflicts_total | Observed lock timeout, deadlock, or serialization failure; SKIP LOCKED misses do not count |
| dlq_sends_total | Application send confirmations, not guessed automatic broker redrive or unknown send outcomes |
| processing_duration_seconds | Monotonic duration of each shared wager invocation, including bounded SQL retries, ending in commit/replay/error; excludes receive/ACK/publication waits |
| outbox_send_attempts_total | Confirmed/error broker sends independently of the SQL publication-completion update |
| outbox_publish_delay_seconds | Database publication time minus event time, observed only after the current lease owner records publication |
| reconciliations_total / reconciliation_discrepancies_total | Valid read attempts by result / completed mismatch observations; repeated mismatches count repeated checks |

Every name above is prefixed with `wagering_`. Labels are finite application enums; wallet/player/provider/message/transaction/event identifiers, URLs, request paths, raw error text, and monetary values are excluded. The metric registry catches update failures so a broken observation cannot replace a financial result or cause broker redelivery. Failed counters/histograms can lose telemetry; they do not provide exactly-once durable accounting.

Durable gauges are wagering_transactions_current (kind/status), wagering_outbox_pending, wagering_outbox_oldest_age_seconds, wagering_reference_pending, and wagering_reference_due. They come from one PostgreSQL statement snapshot using one database clock. Pending outbox includes delayed retries and active leases; oldest age is zero when empty and clamps future timestamps to zero. Reference pending includes not-yet-due checks; due applies the stored next_attempt_at condition.

Each exporter owns a separate pool (maximum two connections) with a two-second connection-acquisition limit and two-second server statement deadline. The client query deadline is 2.5 seconds. Financial ORM connections are not borrowed for scraping. Gauge registries are local to each scrape, so overlapping requests cannot overwrite each other's snapshot. Counts/seconds use Prometheus floating-point values and are operational estimates at very large magnitudes; financial amounts never enter metrics or floating-point calculations.

## Multiple processes and restart

Scrape every process and attach instance/service labels at the scraper. Sum counter rates across instances. Database gauges are replicated views of the same global state: select one target or use max across targets sharing the database rather than summing identical backlog/count samples. Snapshots can differ across targets because requests occur at different times.

After restart, counters and histogram history start empty while durable gauges reconstruct the current state. Death between commit and increment can omit an observation; uncertain sends can produce additional confirmed send observations on recovery. A stale lease owner may count its confirmed send but cannot count a publication-completion delay. Inspect the database, reconciliation results, and correlated logs when investigating those cases.

## Verification

Run `bun run test:system` with the documented local test settings. Tests cover successful/rejected/replayed outcomes, inbox versus transaction duplicates, SQL retry/rollback, reference retry/completion, leases and backlog lag, confirmed/error/uncertain sends, publication completion fencing, reconciliation checks, concurrent consistent scrapes, metrics-update failures, query timeout/503 behavior, and exporter cleanup. Two real worker processes prove independent counters; replacing a worker proves reset plus recovery of persisted transaction gauges. [MVP-11.5 operational acceptance](OPERATIONAL_ACCEPTANCE.md) additionally verifies live API/worker recovery after database connection loss and combined observability failures.
