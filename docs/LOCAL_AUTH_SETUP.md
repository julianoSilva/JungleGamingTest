# Secured local setup and walkthrough (AUTH-08)

The system runs locally with Bun 1.4.5, Docker Desktop/Linux containers and PostgreSQL, LocalStack and Keycloak. No AWS account is needed. `bun run demo` is the automatic, disposable version of this walkthrough: it uses random localhost ports and fresh volumes, real Keycloak tokens, explicit grants and the production API/worker. See [the reproducible demo](LOCAL_DEMO.md).

## Start a clone

The default development runtime is containerized:

```powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
bun install --frozen-lockfile
bun run app:up
```

This includes realm setup, migrations, queues, API and worker health. Use `app:status`, `app:logs` and `app:stop` for the application lifecycle; existing infrastructure is preserved. The token/request examples below use this API unchanged. See [container testing](CONTAINER_TESTING.md). The following host-process workflow remains available for debugging.

From the repository root in PowerShell:

```powershell
bun install --frozen-lockfile
if (!(Test-Path .env)) { Copy-Item .env.example .env }
bun run infra:up
bun run auth:setup
bun run db:migrate
bun scripts/setup-queues.ts
bun run dev
```

In a second terminal in the same folder:

```powershell
bun run dev:worker
```

Defaults: API `http://localhost:3000`, PostgreSQL `localhost:5432`, local broker `127.0.0.1:4566`, Keycloak `http://localhost:8080`, worker metrics `http://localhost:3001/metrics`. Use `bun run infra:status` and `bun run infra:logs` for dependency diagnostics. `/health/live` and `/health/ready` require no token; all business routes and API `/metrics` do. The first image download/startup can take several minutes.

For application containers, complete the initial steps through `auth:setup`, then use this runtime instead of starting host API/worker processes:

```powershell
docker compose --profile app up -d --build --wait --wait-timeout 180
```

The setup container applies migrations and provisions queues. Root Compose includes an auth-setup service; `app:up` runs it before application setup. The API uses the same public issuer as host clients, but fetches JWKS through `http://keycloak:8080` inside the private network. Worker exporter ports are random loopback ports in Compose; inspect them with `docker compose port worker 3001`.

## Local identities

| Identity | Default local credential | Use |
| --- | --- | --- |
| Keycloak bootstrap admin | `admin` / `admin-local` | Infrastructure/realm setup at `http://localhost:8080/admin/`; not an API operator |
| `operator-manager` | `manager-local` | Hosted PKCE login; create/fund, read and reconcile wallets |
| `operator-viewer` | `viewer-local` | Hosted PKCE login; financial reads only |
| `provider-a` | Client secret `provider-a-local` | Client credentials; provider-a submissions and granted reads |
| `provider-b` | Client secret `provider-b-local` | Client credentials; provider-b submissions and granted reads |
| `wagering-monitor` | Client secret `monitor-local` | Client credentials; API metrics only |

These values are local development defaults. `.env.example` names their overrides; `.env` is ignored by Git. The API audience is `wagering-api`; the interactive public client is `wagering-operator`. Players are business records, not login accounts. Wallets initially have no provider grants.

## Acquire tokens and create a wallet

```powershell
$manager = bun scripts/auth-login.ts | ConvertFrom-Json
```

Keep the terminal running, open the URL printed to stderr, and sign in as `operator-manager` on Keycloak's hosted page. The browser returns to `http://127.0.0.1:8400/callback`. The CLI checks random state and exchanges the code with S256 PKCE; it does not ask for the password itself. This terminal invocation finishes after the callback. Keycloak can reuse an existing browser login. To choose another operator, open its printed URL in a separate private browser session or sign out from the existing account first.

```powershell
$managerHeaders = @{ Authorization = "Bearer $($manager.access_token)" }
$providerA = bun scripts/auth-token.ts provider-a | ConvertFrom-Json
$providerB = bun scripts/auth-token.ts provider-b | ConvertFrom-Json
$aHeaders = @{ Authorization = "Bearer $($providerA.access_token)" }
$bHeaders = @{ Authorization = "Bearer $($providerB.access_token)" }
$api = 'http://localhost:3000'
$walletBody = @{ playerId = [guid]::NewGuid().ToString(); initialBalance = @{ amount = '100.00'; currency = 'BRL' } } | ConvertTo-Json
$wallet = Invoke-RestMethod -Method Post -Uri "$api/wallets" -Headers $managerHeaders -ContentType application/json -Body $walletBody
bun run auth:wallet grant provider-a $wallet.id
```

The trusted local grant command uses database credentials, not the provider's bearer token. Repeating a grant is safe; providers cannot grant access or create/fund wallets through HTTP. A provider wallet read before its grant returns `403 ACCESS_DENIED`.

## Submit, replay and isolate providers

```powershell
$externalId = [guid]::NewGuid().ToString()
$submitHeaders = @{ Authorization = $aHeaders.Authorization; 'Idempotency-Key' = "provider-a:$externalId" }
$bet = @{
  providerId = 'provider-a'; externalTransactionId = $externalId
  walletId = $wallet.id; playerId = $wallet.playerId
  roundId = 'local-round'; gameId = 'local-game'; kind = 'BET'
  money = @{ amount = '20.00'; currency = 'BRL' }
} | ConvertTo-Json -Depth 5
$result = Invoke-RestMethod -Method Post -Uri "$api/wagering/transactions" -Headers $submitHeaders -ContentType application/json -Body $bet
$replay = Invoke-RestMethod -Method Post -Uri "$api/wagering/transactions" -Headers $submitHeaders -ContentType application/json -Body $bet
```

Both results have the same transaction ID and **80.00 BRL** balance; the second has `idempotentReplay = true`. New requests use new external IDs and keys. Retry a failed/uncertain submission with the same key and unchanged body.

```powershell
bun run auth:wallet grant provider-b $wallet.id
Invoke-RestMethod -Uri "$api/wallets/$($wallet.id)" -Headers $bHeaders
```

Provider B can now see the shared **80.00 BRL** balance. It still cannot see provider A's transaction through either route. These checks print the expected HTTP status without an error-body dump:

```powershell
try { Invoke-RestMethod -Uri "$api/wagering/transactions/$($result.transactionId)" -Headers $bHeaders } catch { [int]$_.Exception.Response.StatusCode } # 403
try { Invoke-RestMethod -Uri "$api/providers/provider-a/wagering/transactions/$externalId" -Headers $bHeaders } catch { [int]$_.Exception.Response.StatusCode } # 403
bun run auth:wallet revoke provider-b $wallet.id
try { Invoke-RestMethod -Uri "$api/wallets/$($wallet.id)" -Headers $bHeaders } catch { [int]$_.Exception.Response.StatusCode } # 403
Invoke-RestMethod -Method Post -Uri "$api/wallets/$($wallet.id)/reconciliation" -Headers $managerHeaders
```

Reconciliation reports `consistent = true` and **80.00 BRL**. Provider credentials cannot inspect the full ledger or reconcile; a manager cannot impersonate a provider to submit wagers. A shared wallet grant does not share transactions, idempotent outcomes or administrative rights. See [the complete endpoint policy](AUTHORIZATION_CONTRACT.md).

To demonstrate viewer and monitoring scopes:

```powershell
$viewer = bun scripts/auth-login.ts | ConvertFrom-Json # Open its URL in a separate private browser session; sign in as operator-viewer.
$viewerHeaders = @{ Authorization = "Bearer $($viewer.access_token)" }
Invoke-RestMethod -Uri "$api/wallets/$($wallet.id)/ledger" -Headers $viewerHeaders
try { Invoke-RestMethod -Method Post -Uri "$api/wallets" -Headers $viewerHeaders -ContentType application/json -Body $walletBody } catch { [int]$_.Exception.Response.StatusCode } # 403
$monitor = bun scripts/auth-token.ts wagering-monitor | ConvertFrom-Json
$monitorHeaders = @{ Authorization = "Bearer $($monitor.access_token)" }
(Invoke-WebRequest -UseBasicParsing -Uri "$api/metrics" -Headers $monitorHeaders).Content
try { Invoke-RestMethod -Uri "$api/wallets/$($wallet.id)" -Headers $monitorHeaders } catch { [int]$_.Exception.Response.StatusCode } # 403
```

## Lifetimes, updates and resets

Access tokens last **300 seconds** with five seconds of verification clock tolerance. Tokens/role changes do not get immediate introspection-based revocation; wallet grant revocation is checked independently on each new HTTP access/replay. Reacquire expired service tokens using `auth-token.ts` and rebuild the header variables. Rerun `auth-login.ts` for operators. Token responses can contain ID/refresh tokens; only `access_token` goes to the API. The commands retain no token files; keep token responses out of reports, logs and Git.

| Change | Procedure |
| --- | --- |
| Refresh managed realm/client/role settings | `bun run auth:setup`; safe reruns preserve existing operator passwords and financial data |
| Change provider/monitor client secret | Edit its `KEYCLOAK_*_SECRET` in `.env`, rerun `auth:setup`, then reacquire tokens; already issued JWTs remain valid until expiry |
| Reset both local operator passwords | Set `KEYCLOAK_VIEWER_PASSWORD` / `KEYCLOAK_MANAGER_PASSWORD`, then `bun run auth:setup --reset-local-passwords`; normal setup preserves existing passwords |
| Change operator callback port | Set an exact loopback `KEYCLOAK_OPERATOR_REDIRECT_URI` ending in `/callback`, rerun setup, then log in again |
| Change Keycloak host port/issuer | Update `KEYCLOAK_PORT`, `KEYCLOAK_PUBLIC_URL`, host `AUTH_ISSUER` and `AUTH_JWKS_URI` consistently; recreate Keycloak via infrastructure startup, rerun realm setup and restart host API processes |
| Change existing bootstrap admin | Use the existing administrator/Keycloak account procedure; changing bootstrap environment values does not reset an existing admin in the persisted database |
| Rebuild a clean example | `bun run demo` creates and removes its own fresh project/volumes, preserving development data |

PostgreSQL's named volume stores financial data and the separate Keycloak database. Normal `bun run infra:down` retains that volume; `docker compose down --volumes` deletes both databases and is not an authentication repair procedure. LocalStack messages are ephemeral: broker recreation needs queue setup again and does not restore previously published events. Restarting API/worker/Keycloak while preserving PostgreSQL and the running broker retains identities, grants and financial outcomes; the automatic demo verifies this, including Keycloak container recreation.

For complete isolated verification run `bun run test:system`; no TEST_* settings or development services are required. See [TESTING.md](TESTING.md). Live AWS IAM verification and the full-scale ST-36 capacity finding remain deferred. Local startup and the automatic demo require no cloud configuration.
