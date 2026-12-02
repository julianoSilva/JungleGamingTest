# Local operations runbook

Use Bun 1.4.5, Docker Desktop/Linux containers and Docker Compose from the repository root. The supported local environment uses PostgreSQL 17.12 and LocalStack 4.14.0 pinned by image digest. Financial amounts are decimal strings in BRL. Keycloak authenticates API callers; endpoint permissions and current provider-wallet grants are enforced. See [secured local setup](LOCAL_AUTH_SETUP.md) and [authentication boundaries](AUTHENTICATION_BOUNDARY.md).

## Setup and service lifecycle

For a disposable demonstration, run `bun install --frozen-lockfile` then `bun run demo`. This exercises migrations/queues/wagers/recovery/restart/reconciliation and cleans up automatically. See [LOCAL_DEMO.md](LOCAL_DEMO.md) for uncached builds and evidence.

For persistent container development:

```powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
bun install --frozen-lockfile
bun run app:up
bun run app:status
bun run app:logs
```

Startup reuses existing PostgreSQL/LocalStack/Keycloak containers, builds application images, reconciles the managed realm, runs migrations/queue setup and waits for healthy API/worker containers. `app:stop` stops API/worker while retaining infrastructure and data. Apply deliberate infrastructure configuration changes with `infra:up`; `app:up` preserves existing infrastructure rather than silently recreating the broker.

The API is at localhost:3000 and Keycloak at localhost:8080. Worker metrics use random loopback ports; discover them with `docker compose port --index 1 worker 3001`. For host debugging, use `infra:up`, `auth:setup`, migrations/queues and the `dev`/`dev:worker` commands in [the secured walkthrough](LOCAL_AUTH_SETUP.md). Multiple host workers need distinct WORKER_METRICS_PORT values.

Examples below target the persistent development project. `bun run demo` separately rehearses real-token setup, grants, permissions, financial operations and identity/application restart in its generated project with random ports and cleanup. A plain anonymous request to an authenticated endpoint is not a command rehearsal. For isolated manual commands use the exact generated project and mapped API port, not the development defaults.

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
| TEST_DATABASE_URL / TEST_SQS_ENDPOINT | Advanced host-only test:components settings; test:system supplies isolated container settings automatically |
| KEYCLOAK_PUBLIC_URL / KEYCLOAK_PORT | Public identity URL/port; defaults http://localhost:8080 / 8080 |
| AUTH_ISSUER / AUTH_AUDIENCE / AUTH_JWKS_URI | Verified issuer, wagering-api audience and trusted JWKS transport; Compose uses the internal Keycloak URL for JWKS |
| AUTH_PROVIDER_CLIENTS | Trusted client-to-provider mapping; defaults provider-a/provider-b |
| KEYCLOAK_* credentials | Local realm/service/operator setup settings; see LOCAL_AUTH_SETUP.md; normal setup preserves existing operator passwords |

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

Migration names/timestamps are stored in public.schema_migrations; repeated up is a no-op. An advisory lock serializes migration runners, independently of wallet processing. Migration 0005 replaces monetary `numeric(20,2)` typmods with exact `numeric` plus named scale CHECKs: inputs with more than two fractional places are rejected before they can be rounded, while existing range/nonnegative safeguards remain. This includes extra zeroes such as `25.000`; valid integer or one-place inputs remain exact and API output stays fixed at two places.

To revert the latest migration in an empty disposable environment, use `bun run db:rollback` or the container CLI with `down`. Migration 0005 down restores the previous `numeric(20,2)` types and their input-rounding behavior; reverting 0004 removes provider_wallet_access grants, and older rollbacks can remove financial tables. Stop application writers first and retain a database backup before any rollback of data you need. The demo includes latest-down/up only before creating financial fixtures; rollback is not a discrepancy repair procedure.

Queue setup creates/reuses the input queue, DLQ and separate integration-events queue. Input visibility is 30 seconds, long polling 20 seconds and redrive maxReceiveCount 5. The DLQ retention is 14 days. Repeating setup with unchanged attributes preserves existing queues; it does not purge messages. Changing immutable FIFO characteristics or incompatible attributes is a queue migration, not an automatic reset.

## Health, metrics and reconciliation

```powershell
Invoke-RestMethod http://localhost:3000/health/live
Invoke-RestMethod http://localhost:3000/health/ready
$monitor = bun scripts/auth-token.ts wagering-monitor | ConvertFrom-Json
$monitorHeaders = @{ Authorization = "Bearer $($monitor.access_token)" }
$metrics = (Invoke-WebRequest -UseBasicParsing http://localhost:3000/metrics -Headers $monitorHeaders).Content
$metrics -split "`n" | Select-String 'wagering_(outbox_|reference_|retries_|lock_conflicts_|duplicates_)'
$workerAddress = docker compose port --index 1 worker 3001
Invoke-WebRequest "http://$workerAddress/metrics" | Select-Object -ExpandProperty Content
```

Both health endpoints remain public. API metrics require a monitor access token; an anonymous scrape returns 401. Reacquire the five-minute token before expiry. The private worker exporter has no HTTP JWT requirement. Liveness performs no dependency I/O. Readiness checks PostgreSQL and all three named queues; 503 reports sanitized dependency booleans. It does not check migration completeness, financial reconciliation or worker availability. Rejected wagers, pending references, backlog and discrepancies do not themselves make reachable dependencies unready. A failed durable-state metrics read returns sanitized 503 rather than stale or zero gauges.

API and each worker have independent counters/histograms that reset on restart. Scrape all instances for rates; select one target or use max for replicated database gauges rather than summing the same global backlog. See [METRICS.md](METRICS.md).

After creating a wallet using the [HTTP examples](HTTP_API.md), acquire a manager token via the hosted login URL (sign in as operator-manager), then inspect/reconcile:

```powershell
$manager = bun scripts/auth-login.ts | ConvertFrom-Json
$managerHeaders = @{ Authorization = "Bearer $($manager.access_token)" }
Invoke-RestMethod "http://localhost:3000/wallets/$($wallet.id)" -Headers $managerHeaders
Invoke-RestMethod "http://localhost:3000/wallets/$($wallet.id)/ledger?limit=50" -Headers $managerHeaders
Invoke-RestMethod -Method Post "http://localhost:3000/wallets/$($wallet.id)/reconciliation" -Headers $managerHeaders
```

Reconciliation reads one database statement snapshot, takes no wallet write lock and makes no repair. Both a consistent report and a discrepancy return 200; inspect consistent and difference, not only HTTP success. An operator missing-wallet read returns 404; provider UUID reads return generic 403 for absent or inaccessible wallets. Providers cannot inspect full ledgers or reconcile. Pause affected upstream traffic and preserve IDs/evidence if a discrepancy appears; investigate ledger/invariants and restore through an agreed recovery process rather than editing ledger entries or balances.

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
| 401 / 403 on API operations | Reacquire expired/invalid access tokens; check caller permission, trusted provider mapping and current wallet grant. Grant via auth:wallet using trusted database credentials; never switch keys or identities to bypass denial |
| Connection refused at 5432/4566 | Check infra:status/infra:logs, Docker Linux engine and host ports; wait for healthy services, then rerun migration/queue setup |
| Readiness postgres false / metrics 503 | Restore PostgreSQL; inspect safe readiness_pool/metrics_pool/orm_pool codes; idle connections are replaced and later work retries |
| Readiness sqs false / worker fails startup | Confirm region/endpoint and all three configured queues, then rerun provisioning; creation of input alone is insufficient |
| Uncertain HTTP outcome / 503 | Read by transaction or provider/external ID if known; retry the exact original key and business payload; never create a new key to bypass an accepted outcome |
| Lock conflicts / retries | Correlate wallet IDs and SQL retry logs; same-wallet writers serialize, different wallets can progress; do not add a process-global lock |
| PENDING_REFERENCE persists | Verify the referenced operation's identity/status; worker retries from one second up to five minutes and expires after an absolute 24 hours |
| Outbox backlog rises | Inspect worker exporter and outbox_publish_failed/retry_scheduled; restore broker/worker; an interrupted claim becomes eligible after its 60-second lease expires |
| Duplicate/out-of-order integration events | Deduplicate stable eventId durably downstream; walletVersion helps interpret balance changes; FIFO deduplication is not an exactly-once guarantee |

FAILED is reserved for a proven permanent accepted failure. The runtime does not manufacture FAILED for a storage outage or exhausted transient SQL retries. REJECTED and accepted pending references are durable business outcomes and are ACKed; reference continuation is database-owned after that ACK.

The agreed [failure policy and controlled broker recovery procedure](BROKER_RECOVERY.md) explains why unknown errors do not create permanent financial failures. `bun run broker:recover` previews retained published events; `--apply` replays their original envelopes only after operator quiescence and queue checks. Pending outbox work remains with the normal publisher. This cannot restore unaccepted intake or unarchived DLQ messages.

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
bun run app:up
```

Restarting API/worker preserves database/broker containers. Workers stop intake, close the exporter, drain current work for 25 seconds, then bound receipt release and resource cleanup at five seconds each. Compose gives workers 40 seconds; externally stopped production workers and in-flight draining are covered by runtime acceptance. SIGKILL can interrupt any point: SQL rolls back uncommitted work, committed inbox results replay after visibility expiry, reference rows remain durable and outbox leases recover. No late abandoned handler may ACK another consumer's receipt.

`bun run infra:down`/`docker compose down` retain the PostgreSQL named volume. LocalStack has no configured persistence mode/volume: recreating it loses broker state. Reprovision missing queues before app startup, but already-published outbox events are not reconstructed automatically. For a fresh disposable environment, reset database and broker together via the demo rather than pairing old financial state with a silently emptied event queue. See [persistence limits](LOCAL_DEMO.md#runtime-and-queue-persistence-scope).

## Verification

`bun run test:system` builds automatic isolated container component services, then requires the real-Keycloak multi-instance runtime and focused identity suite. It needs Bun/Docker, not manual TEST_* settings or development services. `test:components` retains the advanced host-only preflight path. Stress/load use real tokens; see [container testing](CONTAINER_TESTING.md), [current test evidence](evidence/2026-12-02/container-auth-tests.json) and [secured demo](LOCAL_DEMO.md). The original [MVP sign-off](MVP_SIGNOFF.md) and the following rehearsal results are historical.

## Historical MVP-12 command rehearsal

MVP-12.4 command rehearsal on 2026-12-01 passed in disposable project `wager-demo-5f8b8e956c76`: 35 recorded commands/checks, host migration up/repeated up/latest down/up, host/container queue provisioning, Compose setup/status/logs, public health and all business read/write routes, API/worker metrics, correlated JSON logs, DLQ fixture receive/release, and API/worker restart/stop/start with saved replay and reconciliation. The DLQ sample was a diagnostic-only fixture in the disposable broker; no development messages were received, deleted or redriven. The source replay procedure is manual guidance, not a claim of automated bulk-redrive verification. Cleanup completed; generated evidence is `.demo/runbook-wager-demo-5f8b8e956c76.json`.

The README `bun run demo` command also passed in `wager-demo-7f70666b5f33` with cleanup, 11 verified events and final 85.00 BRL reconciliation. `bun run test:system` passed strict type checking and 398 tests across 25 files, zero failures/service-dependent skips, in 126.47 seconds for the runner. Local file links and diff whitespace checks passed. These results describe the uncommitted MVP-12.4 working tree on `962ac71`; they do not replace MVP-12.5 final revision sign-off.
