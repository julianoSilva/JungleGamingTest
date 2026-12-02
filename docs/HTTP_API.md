# HTTP API

Run `bun run dev` after applying migrations, provisioning queues and running `bun run auth:setup`. Business routes and API metrics require a valid Keycloak access token and the [operation/resource permissions](RESOURCE_AUTHORIZATION.md); only health is public. Providers must have explicit wallet grants and may read only their own transactions. Managers create/fund/reconcile wallets, viewers inspect ledger/history, and monitors scrape API metrics. Financial player/wallet/currency/reference checks still apply independently.

Prepare `$operatorHeaders` using `bun scripts/auth-login.ts` and an operator-manager login, and `$providerHeaders` using `bun scripts/auth-token.ts provider-a`. Each is a hashtable with `Authorization = "Bearer $($tokens.access_token)"` from its respective token response. Keep tokens out of saved examples/logs. An administrator must explicitly grant the newly created wallet before provider submission.

## Endpoints

| Method | Path | Result |
|---|---|---|
| POST | `/wallets` | Create a wallet, with atomic opening funding when positive; 201 |
| GET | `/wallets/:walletId` | Current balance and version; 200 |
| GET | `/wallets/:walletId/ledger?cursor=...&limit=50` | Stable cursor page `{ items, nextCursor }`; 200 |
| POST | `/wallets/:walletId/reconciliation` | Read-only wallet/ledger audit, including discrepancy reports; 200 |
| POST | `/wagering/transactions` | Submit through the shared HTTP/SQS processing use case |
| GET | `/wagering/transactions/:transactionId` | Historical transaction by internal UUID; 200 |
| GET | `/providers/:providerId/wagering/transactions/:externalTransactionId` | Historical transaction by provider/external identity; 200 |
| GET | `/health/live` | Process liveness |
| GET | `/health/ready` | PostgreSQL and configured SQS queue readiness; 200 or 503 |
| GET | `/metrics` | Process observations plus snapshot-consistent database gauges in Prometheus text; 200 or sanitized 503 |

## Reconcile a wallet

POST `/wallets/:walletId/reconciliation` with no body or `{}` and no query parameters. No Idempotency-Key is required or reserved. X-Correlation-Id is optional, validated as for wager submission, and returned in the response. Each call reads a fresh snapshot; it never repairs financial state.

```powershell
Invoke-RestMethod -Method Post -Uri "http://localhost:3000/wallets/$($wallet.id)/reconciliation" -Headers $operatorHeaders
```

```json
{
  "walletId": "0192f291-27dd-7d3f-8071-5f8685deef37",
  "storedBalance": { "amount": "100.00", "currency": "BRL" },
  "calculatedBalance": { "amount": "100.00", "currency": "BRL" },
  "difference": { "amount": "0.00", "currency": "BRL" },
  "consistent": true,
  "checkedEntries": 1
}
```

The difference is stored minus calculated, serialized exactly with two decimal places, including a negative sign when needed. All ledger credits/debits count, including opening funding. An existing empty wallet returns zero balances and checkedEntries 0; a missing wallet returns 404 WALLET_NOT_FOUND. Both consistent and inconsistent reports return 200, with consistent false identifying a discrepancy. Invalid parameters return 400; storage errors return sanitized 500/503 errors, never partial reports.

Wallet, ledger sum, and count share one read-only PostgreSQL statement snapshot without wallet write locks. The query timeout is five seconds; ORM pool acquisition is bounded at five seconds. Shared logging records discrepancies without monetary amounts, and metrics count completed discrepancy checks. See [OBSERVABILITY_CONTRACT.md](OBSERVABILITY_CONTRACT.md) and [METRICS.md](METRICS.md).

## Submit a wager

Use application/json and exactly one Idempotency-Key header. It is mandatory; no key is derived automatically. The optional X-Correlation-Id is 1–128 visible ASCII characters; duplicate correlation headers are rejected. A supplied correlation ID is returned in the submission response header; otherwise one is generated. Correlation metadata never changes business hashing or replay identity.

The body contains only business fields from [PROCESSING_CONTRACT.md](PROCESSING_CONTRACT.md). Do not include the SQS envelope, idempotencyKey, generated transaction ID, or timestamps. Amounts must be decimal strings; only BRL is accepted. BET/WIN/REFUND/ROLLBACK require positive money; LOSS requires zero. REFUND/ROLLBACK require referenceExternalTransactionId. OPENING and the internal provider namespace cannot be submitted externally.

```powershell
$walletBody = @{ playerId = [guid]::NewGuid().ToString(); initialBalance = @{ amount = '100.00'; currency = 'BRL' } } | ConvertTo-Json
$wallet = Invoke-RestMethod -Method Post -Uri http://localhost:3000/wallets -Headers $operatorHeaders -ContentType application/json -Body $walletBody
bun run auth:wallet grant provider-a $wallet.id
$externalId = [guid]::NewGuid().ToString()
$headers = @{ Authorization = $providerHeaders.Authorization; 'Idempotency-Key' = "provider-a:$externalId"; 'X-Correlation-Id' = [guid]::NewGuid().ToString() }
$body = @{
  providerId = 'provider-a'; externalTransactionId = $externalId
  walletId = $wallet.id; playerId = $wallet.playerId
  roundId = 'round-1'; gameId = 'game-1'; kind = 'BET'
  money = @{ amount = '20.00'; currency = 'BRL' }
} | ConvertTo-Json -Depth 5
$result = Invoke-RestMethod -Method Post -Uri http://localhost:3000/wagering/transactions -Headers $headers -ContentType application/json -Body $body
# Exact retry: same transaction ID and original 80.00 balance; idempotentReplay becomes true.
Invoke-RestMethod -Method Post -Uri http://localhost:3000/wagering/transactions -Headers $headers -ContentType application/json -Body $body
Invoke-RestMethod -Uri "http://localhost:3000/wagering/transactions/$($result.transactionId)" -Headers $providerHeaders
$encodedExternal = [uri]::EscapeDataString($externalId)
Invoke-RestMethod -Uri "http://localhost:3000/providers/provider-a/wagering/transactions/$encodedExternal" -Headers $providerHeaders
```

Submission returns transactionId, status, balance, and idempotentReplay, with failureCode for a terminal rejection/failure. Exact retries retain the original terminal balance even after other wallet activity. Repeating a pending operation returns its saved pending outcome without rescheduling; reference continuation is performed by the running reference worker.

Missing/invalid authentication returns 401. Permission, provider-identity or wallet-grant denial returns generic 403 ACCESS_DENIED, including replay and inaccessible global-key conflicts. Absent and inaccessible provider wallet/internal transaction UUIDs both return 403; an absent external transaction in the caller's own namespace retains 404. Operators retain normal missing-resource 404s. Grant-storage failures return sanitized 503. Denial has no committed financial/inbox/outbox/idempotency effects.

| Submission status/error | HTTP |
|---|---|
| PROCESSED, including exact processed replay | 200 |
| PENDING / PENDING_REFERENCE | 202 |
| REJECTED business outcome, including rejection replay | 422 |
| Accepted terminal FAILED outcome | 500 with transactionId/status/failureCode |
| Invalid input, headers, money, UUID, currency, or JSON | 400 |
| Missing wallet/transaction | 404 |
| IDEMPOTENCY_CONFLICT / EXTERNAL_TRANSACTION_CONFLICT | 409 |
| STORAGE_UNAVAILABLE | 503; retry the same key/payload |
| Unexpected storage/programming error | 500 with code, without a fabricated transaction outcome |

Malformed/error responses follow `{ statusCode, code, message }`, consistently across wallet and wagering routes. Parser errors are sanitized rather than echoing JSON fragments; unexpected exceptions never expose SQL. The established readiness dependency-check payload is preserved. Error responses have an X-Correlation-Id header.

## Transaction lookup

Both lookup routes return the same TransactionView for the same record. An existing PENDING, PENDING_REFERENCE, REJECTED, or FAILED record returns 200 with its persisted status; only an absent record returns 404 TRANSACTION_NOT_FOUND. UUIDs are normalized to lowercase; provider/external identifiers remain case sensitive. URL-encode external IDs, especially those containing slash or colon.

The view includes normalized business fields, the saved historical balance/status/failureCode, resolved referenceTransactionId or null, createdAt, and processedAt (null unless PROCESSED). It omits idempotency keys, payload hashes, raw result JSON, and idempotentReplay. Internal OPENING records are readable for ledger auditing by either route, including the reserved `__internal__` provider lookup; submission remains prohibited. Missing/inconsistent saved results fail closed with STORAGE_FAILURE instead of reconstructing an outcome from the current wallet.

The current balance is available from the wallet endpoint. The worker publishes committed outbox events asynchronously and automatically resumes due pending references. See [RECOVERY_WORKERS.md](RECOVERY_WORKERS.md) and the [operations runbook](OPERATIONS.md).

## Verification

The PostgreSQL HTTP suite boots the actual AppModule on an ephemeral localhost port and tests all operation kinds, both lookups, historical replay, rejection/pending/FAILED mappings, opening audit, conflict identities, duplicate/missing headers, malformed JSON, encoded identifiers, concurrent requests, and sanitized infrastructure failures. SQS recovery tests also submit over HTTP and then deliver the same operation through real LocalStack, proving one persistent financial result across transports.
