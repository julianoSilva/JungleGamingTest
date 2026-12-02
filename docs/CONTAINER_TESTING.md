# Container development and authenticated test suites

Start the persistent local system from the repository root:

```powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
bun install --frozen-lockfile
bun run app:up
bun run app:status
```

`app:up` starts PostgreSQL, LocalStack and Keycloak, builds the application image, reconciles the managed realm, runs migrations/queue provisioning and starts healthy API/worker containers. Existing infrastructure containers are reused without recreation, preserving their database and broker state. Application containers can be rebuilt independently. The API is at `http://localhost:3000`; Keycloak is at `http://localhost:8080`. Authentication/token acquisition and grants follow [the secured walkthrough](LOCAL_AUTH_SETUP.md). `app:logs` shows application/setup logs; `app:stop` stops API/worker while retaining infrastructure and data.

The `auth-setup` Compose service receives local configuration from `.env`; it does not reset existing operator passwords. API and worker startup include health checks. `infra:up` remains the command for deliberately applying infrastructure configuration changes. `app:up` preserves already running infrastructure even if its Compose configuration has changed, so it is not an infrastructure reconfiguration command.

## Main verification command

```powershell
bun run test:system
```

No `TEST_DATABASE_URL`, `TEST_SQS_ENDPOINT`, manual migration or pre-existing development service is required. The command builds an isolated container image and runs four required stages sequentially:

1. Strict TypeScript and every discovered unit/component/concurrency/recovery test in a Linux Bun container against disposable PostgreSQL/LocalStack. Component security fixtures retain deterministic signed identities for invalid claims, races and injected failures. Their normal production guards remain enabled.
2. Actual three-API/three-worker containers using real Keycloak-issued identities, explicit trusted wallet grants and the production JWKS validator. Runtime financial, crash/restart and cross-instance authorization checks share the same deployment.
3. Focused real-Keycloak HTTP security acceptance, including actual token expiry, signing-key rotation/retirement and identity-service outage/restart. This stage orchestrates containers from the host and boots focused AppModule instances for cache/configuration cases; it does not require a Docker socket inside the test container.
4. Controlled broker-replacement recovery in a separate generated PostgreSQL/LocalStack project: retained published events replay unchanged, pending events publish normally, and durable consumer deduplication survives replacement. See [recovery policy and procedure](BROKER_RECOVERY.md). Reports are under `.broker-recovery/`.

The component container shares only its disposable LocalStack service's network namespace, so recovery fixtures continue to use a loopback-only broker endpoint. It has no Docker socket, privileged mode or host network. Test orchestration stays on the host; application/dependency containers use private Compose networks and random loopback ports. Only generated project containers/volumes are removed. Stage failures fail the entire command. Component logs and stage reports are retained under ignored `.system-tests/`; runtime and focused identity reports remain under `.runtime-acceptance/` and `.auth-infra/`.

For an existing local test database/broker, `bun run test:components` retains the advanced host-only path with both `TEST_*` variables. `bun test` still permits service-dependent skips and is not complete system verification.

## Stress and load with real authentication

```powershell
bun run test:stress --profile quick
bun run test:stress --scenarios 37-39 --operations 100 --concurrency 4
bun run test:load --duration 30 --concurrency 4
```

Each creates its own PostgreSQL, LocalStack, Keycloak, three APIs and three workers. Successful requests use real service-account or hosted-PKCE operator tokens. Tokens are cached and renewed before expiry; concurrent renewals for one caller share a single acquisition. An explicit `Authorization` header is always preserved, including invalid/empty credentials in denial cases. Token bodies and client secrets are not written into reports or measurements.

The original ST-01 through ST-36 IDs remain stable. Added scenarios:

| ID | Scenario |
| --- | --- |
| ST-37 | Concurrent anonymous, tampered-token and forbidden-caller traffic; wallet/transaction/ledger/inbox/outbox effects remain unchanged |
| ST-38 | Foreign transaction lookups and global-key replay are denied even with shared-wallet access; current grant revocation takes effect immediately |
| ST-39 | Actual short-lived Keycloak token expires, denied traffic creates no effects, and concurrent renewal acquires one valid replacement |

Quick mode includes the three new authentication scenarios; full mode has 39 scenarios. Load mode first runs ST-37/38/39, then ST-36's timed authenticated HTTP/SQS workload. Additional provider clients such as `stress` and `runtime` exist only in the disposable realm and map to the existing business namespaces; they do not change the development realm. Wallet grants are explicit trusted setup writes after wallet creation, with no automatic grant trigger in runtime/stress deployments. Direct SQS input remains trusted internal admission and carries no bearer token.

Short/local runs validate behavior, not production capacity. The previously deferred full-scale ST-36 finding and live AWS IAM verification remain deferred; an authenticated short run does not replace those results. LocalStack is a transport/policy-storage fixture, not proof of AWS IAM enforcement.
