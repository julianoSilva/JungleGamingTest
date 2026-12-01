# Local operations runbook

Use Bun 1.4.5, Docker Desktop/Linux containers and Docker Compose from the repository root. The supported local environment uses PostgreSQL 17.12 and LocalStack 4.14.0 pinned by image digest. Financial amounts are decimal strings in BRL. Authentication is deferred; see [the explicit auth boundary](AUTHENTICATION_BOUNDARY.md).

## Setup and service lifecycle

For a disposable demonstration, run `bun install --frozen-lockfile` then `bun run demo`. This exercises migrations/queues/wagers/recovery/restart/reconciliation and cleans up automatically. See [LOCAL_DEMO.md](LOCAL_DEMO.md) for uncached builds and evidence.

For persistent local development:

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
bun install --frozen-lockfile
bun run infra:up
bun run infra:status
bun run db:migrate
bun scripts/setup-queues.ts
bun run dev
```

Run `bun run dev:worker` in a second terminal. Bun loads `.env`. Multiple host workers need distinct WORKER_METRICS_PORT values to avoid listener collisions. Use Ctrl+C to close foreground processes; real Linux SIGTERM behavior is exercised by the Docker runtime acceptance command.

Alternatively run the entire regular Compose application:

```powershell
docker compose --profile app up -d --build --wait --wait-timeout 180
docker compose ps -a
docker compose logs --tail 100 setup api worker
```

The setup service applies migrations and provisions all three queues before API/worker startup. To scale workers, add `--scale worker=3` to the up command. Regular Compose publishes PostgreSQL 5432, LocalStack 4566 and API 3000; worker metrics use random localhost ports. For three APIs as well as three workers without fixed-port conflicts, use `bun run test:runtime` and its isolated Compose project.

The examples below target the regular Compose project. To rehearse them without touching development data, use the demo Compose file and a fresh project, passing `-p <project> -f scripts/demo/compose.yaml` to every Compose command and setting ISOLATED_PROJECT to the same generated project name. Discover that project's API port with `docker compose ... port api 3000` and use it instead of localhost:3000. The demo runner manages this automatically; commands in this runbook were also rehearsed with explicit isolated project arguments.

## Configuration

| Setting | Host default / meaning |
| --- | --- |
| DATABASE_URL | Required; .env.example uses postgresql://wagering:wagering@localhost:5432/wagering |
| PORT | API port 3000; integer 1–65535 |
| WORKER_METRICS_PORT | Worker exporter 3001; choose a distinct host port per worker; 0 assigns an ephemeral port |
| AWS_REGION | us-east-1 |
| AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY | Standard AWS SDK credentials; test/test for LocalStack only |
| SQS_ENDPOINT | http://localhost:4566 for host development; omit to use normal AWS SDK endpoint resolution |
| SQS_INPUT_QUEUE_NAME | wager-transactions.fifo |
| SQS_DLQ_NAME | wager-transactions-dlq.fifo |
| SQS_EVENTS_QUEUE_NAME | wager-events.fifo |
| NODE_ENV | development in .env.example; not a financial policy switch |
| TEST_DATABASE_URL / TEST_SQS_ENDPOINT | Separate test-runner settings, not application configuration |

Compose supplies its own internal DATABASE_URL (`postgres:5432`) and SQS_ENDPOINT (`localstack:4566`). Editing a host .env does not override those explicit service values. If customizing queue names in Compose, pass the same settings to setup, API and every worker. FIFO queue names must retain the .fifo suffix. There is no environment switch that disables idempotency, ledger protections or financial validation. Retry/lease/shutdown defaults below are implemented constants, not tunable environment options.

## Migrations and queues

```powershell
# Host commands with .env:
bun run db:migrate
bun scripts/setup-queues.ts
# Equivalent container CLI commands:
docker compose --profile app run --rm setup bun scripts/migrate.ts up
docker compose --profile app run --rm setup bun scripts/setup-queues.ts
```

Migration names/timestamps are stored in public.schema_migrations; repeated up is a no-op. An advisory lock serializes migration runners, independently of wallet processing. To revert the latest migration in an empty disposable environment, use `bun run db:rollback` or the container CLI with `down`. The current latest down migration drops all five financial tables. Stop application writers first and retain a database backup before any rollback of data you need. The demo proves latest-down/up only before creating financial fixtures; rollback is not a discrepancy repair procedure.

Queue setup creates/reuses the input queue, DLQ and separate integration-events queue. Input visibility is 30 seconds, long polling 20 seconds and redrive maxReceiveCount 5. The DLQ retention is 14 days. Repeating setup with unchanged attributes preserves existing queues; it does not purge messages. Changing immutable FIFO characteristics or incompatible attributes is a queue migration, not an automatic reset.

## Health, metrics and reconciliation

```powershell
Invoke-RestMethod http://localhost:3000/health/live
Invoke-RestMethod http://localhost:3000/health/ready
$metrics = (Invoke-WebRequest http://localhost:3000/metrics).Content
$metrics -split "`n" | Select-String 'wagering_(outbox_|reference_|retries_|lock_conflicts_|duplicates_)'
$workerAddress = docker compose port --index 1 worker 3001
Invoke-WebRequest "http://$workerAddress/metrics" | Select-Object -ExpandProperty Content
```

Liveness performs no dependency I/O. Readiness checks PostgreSQL and all three named queues; 503 reports sanitized dependency booleans. It does not check migration completeness, financial reconciliation or worker availability. Rejected wagers, pending references, backlog and discrepancies do not themselves make reachable dependencies unready. A failed durable-state metrics read returns sanitized 503 rather than stale or zero gauges.

API and each worker have independent counters/histograms that reset on restart. Scrape all instances for rates; select one target or use max for replicated database gauges rather than summing the same global backlog. See [METRICS.md](METRICS.md).

After creating a wallet using the [HTTP examples](HTTP_API.md), inspect current state and reconcile:

```powershell
Invoke-RestMethod "http://localhost:3000/wallets/$($wallet.id)"
Invoke-RestMethod "http://localhost:3000/wallets/$($wallet.id)/ledger?limit=50"
Invoke-RestMethod -Method Post "http://localhost:3000/wallets/$($wallet.id)/reconciliation"
```

Reconciliation reads one database statement snapshot, takes no wallet write lock and makes no repair. Both a consistent report and a discrepancy return 200; inspect consistent and difference, not only HTTP success. A missing wallet returns 404. Pause affected upstream traffic and preserve IDs/evidence if a discrepancy appears; investigate ledger/invariants and restore through an agreed recovery process rather than editing ledger entries or balances.

## Logs and failure diagnosis

```powershell
$correlationId = 'replace-with-observed-correlation-id'
docker compose logs --no-color --no-log-prefix --tail 500 api worker |
  Where-Object { $_ -match '^\{' } |
  ForEach-Object { $_ | ConvertFrom-Json } |
  Where-Object { $_.correlationId -eq $correlationId }
```

Follow transactionId, messageId, eventId, source and stage. Logs omit raw payloads, monetary amounts, SQL, keys, token/credential headers and receipt handles. They are best effort; PostgreSQL results/inbox/outbox and reconciliation are authoritative. See [LOGGING.md](LOGGING.md).

| Symptom | Check and response |
| --- | --- |
| Connection refused at 5432/4566 | Check infra:status/infra:logs, Docker Linux engine and host ports; wait for healthy services, then rerun migration/queue setup |
| Readiness postgres false / metrics 503 | Restore PostgreSQL; inspect safe readiness_pool/metrics_pool/orm_pool codes; idle connections are replaced and later work retries |
| Readiness sqs false / worker fails startup | Confirm region/endpoint and all three configured queues, then rerun provisioning; creation of input alone is insufficient |
| Uncertain HTTP outcome / 503 | Read by transaction or provider/external ID if known; retry the exact original key and business payload; never create a new key to bypass an accepted outcome |
| Lock conflicts / retries | Correlate wallet IDs and SQL retry logs; same-wallet writers serialize, different wallets can progress; do not add a process-global lock |
| PENDING_REFERENCE persists | Verify the referenced operation's identity/status; worker retries from one second up to five minutes and expires after an absolute 24 hours |
| Outbox backlog rises | Inspect worker exporter and outbox_publish_failed/retry_scheduled; restore broker/worker; an interrupted claim becomes eligible after its 60-second lease expires |
| Duplicate/out-of-order integration events | Deduplicate stable eventId durably downstream; walletVersion helps interpret balance changes; FIFO deduplication is not an exactly-once guarantee |

FAILED is reserved for a proven permanent accepted failure. The runtime does not manufacture FAILED for a storage outage or exhausted transient SQL retries. REJECTED and accepted pending references are durable business outcomes and are ACKed; reference continuation is database-owned after that ACK.

## DLQ inspection and controlled replay

Use the CLI bundled in the LocalStack container; no host AWS CLI is required. Substitute configured queue names/region if changed:

```powershell
$dlqUrl = (docker compose exec -T localstack awslocal sqs get-queue-url --region us-east-1 --queue-name wager-transactions-dlq.fifo | ConvertFrom-Json).QueueUrl
docker compose exec -T localstack awslocal sqs get-queue-attributes --region us-east-1 --queue-url $dlqUrl --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible
$sample = docker compose exec -T localstack awslocal sqs receive-message --region us-east-1 --queue-url $dlqUrl --max-number-of-messages 1 --wait-time-seconds 1 --visibility-timeout 30 --message-system-attribute-names All | ConvertFrom-Json
if ($sample.Messages) {
  # Inspect the body locally; receiving temporarily hides it and increases receive count.
  $sample.Messages[0].Body | ConvertFrom-Json
  docker compose exec -T localstack awslocal sqs change-message-visibility --region us-east-1 --queue-url $dlqUrl --receipt-handle $sample.Messages[0].ReceiptHandle --visibility-timeout 0
}
```

There is no non-consuming SQS peek. This sample deliberately does not delete the DLQ message. Bodies/receipt handles are diagnostic input and should not be copied into application logs. Stop and investigate malformed payloads, identity/hash conflicts, domain failures and repeat infrastructure errors before deciding to replay.

For a transient failure with a valid original envelope, restore the dependency, then resubmit that same business operation to the input queue using its original business key/provider/external identity and wallet FIFO group. Preserve the original application messageId/body for uncertain committed delivery; use a fresh transport MessageDeduplicationId when intentionally requesting redelivery inside FIFO's deduplication window. Confirm successful processing/replay, one financial effect and reconciliation before deleting the original DLQ copy. Correcting a malformed envelope may require a new application delivery ID because inbox hashes bind messageId to content; do not alter an already accepted business identity or reopen terminal records. This runbook provides no blind bulk redrive/purge command.

## Restart and shutdown

```powershell
docker compose restart --timeout 40 api worker
docker compose stop --timeout 40 api worker
docker compose --profile app up -d --wait --wait-timeout 180 api worker
```

Restarting API/worker preserves database/broker containers. Workers stop intake, close the exporter, drain current work for 25 seconds, then bound receipt release and resource cleanup at five seconds each. Compose gives workers 40 seconds; externally stopped production workers and in-flight draining are covered by runtime acceptance. SIGKILL can interrupt any point: SQL rolls back uncommitted work, committed inbox results replay after visibility expiry, reference rows remain durable and outbox leases recover. No late abandoned handler may ACK another consumer's receipt.

`bun run infra:down`/`docker compose down` retain the PostgreSQL named volume. LocalStack has no configured persistence mode/volume: recreating it loses broker state. Reprovision missing queues before app startup, but already-published outbox events are not reconstructed automatically. For a fresh disposable environment, reset database and broker together via the demo rather than pairing old financial state with a silently emptied event queue. See [persistence limits](LOCAL_DEMO.md#runtime-and-queue-persistence-scope).

## Verification

`bun run test:system` requires TEST_DATABASE_URL and TEST_SQS_ENDPOINT and runs strict TypeScript plus every discovered test. `bun run test:runtime` uses fresh Docker resources for three APIs/three workers and actual crash/signal recovery. `bun run demo` verifies fresh CLI lifecycle and the financial walkthrough. Settings, evidence locations and coverage are in [TESTING.md](TESTING.md), [RUNTIME_ACCEPTANCE.md](RUNTIME_ACCEPTANCE.md) and [LOCAL_DEMO.md](LOCAL_DEMO.md). Final local acceptance is recorded in [MVP_SIGNOFF.md](MVP_SIGNOFF.md).

MVP-12.4 command rehearsal on 2026-12-01 passed in disposable project `wager-demo-5f8b8e956c76`: 35 recorded commands/checks, host migration up/repeated up/latest down/up, host/container queue provisioning, Compose setup/status/logs, public health and all business read/write routes, API/worker metrics, correlated JSON logs, DLQ fixture receive/release, and API/worker restart/stop/start with saved replay and reconciliation. The DLQ sample was a diagnostic-only fixture in the disposable broker; no development messages were received, deleted or redriven. The source replay procedure is manual guidance, not a claim of automated bulk-redrive verification. Cleanup completed; generated evidence is `.demo/runbook-wager-demo-5f8b8e956c76.json`.

The README `bun run demo` command also passed in `wager-demo-7f70666b5f33` with cleanup, 11 verified events and final 85.00 BRL reconciliation. `bun run test:system` passed strict type checking and 398 tests across 25 files, zero failures/service-dependent skips, in 126.47 seconds for the runner. Local file links and diff whitespace checks passed. These results describe the uncommitted MVP-12.4 working tree on `962ac71`; they do not replace MVP-12.5 final revision sign-off.
