# Local Keycloak infrastructure (AUTH-02)

AUTH-02 supplies persistent local identity infrastructure. [AUTH-03 now provisions the wagering realm and application identities](KEYCLOAK_REALM.md) with `bun run auth:setup`; API token validation begins in AUTH-04. The current wagering API still accepts requests without a token. The existing stress throughput findings remain open.

## Start and inspect

```powershell
bun run infra:up
bun run infra:status
bun run infra:logs
```

Docker Desktop must use Linux containers. These commands now start PostgreSQL, LocalStack and Keycloak, waiting up to 240 seconds for health. Existing `.env` files work with the local defaults; new settings are listed in `.env.example`. Do not overwrite an existing `.env` to obtain them.

| Setting | Local default / meaning |
| --- | --- |
| Admin console | `http://localhost:8080/admin/` |
| `KEYCLOAK_ADMIN_USERNAME` | `admin` |
| `KEYCLOAK_ADMIN_PASSWORD` | `admin-local`; initial bootstrap only |
| `KEYCLOAK_DB_PASSWORD` | `keycloak-local`; dedicated PostgreSQL login |
| `KEYCLOAK_PORT` | `8080`; host port, published on loopback only |
| `KEYCLOAK_PUBLIC_URL` | `http://localhost:8080`; canonical advertised URL |
| Future `AUTH_ISSUER` | `http://localhost:8080/realms/wagering` |
| Future `AUTH_AUDIENCE` | `wagering-api` |
| Future host `AUTH_JWKS_URI` | `http://localhost:8080/realms/wagering/protocol/openid-connect/certs` |
| Future container `AUTH_JWKS_URI` | `http://keycloak:8080/realms/wagering/protocol/openid-connect/certs` |

The pinned image is Keycloak **26.8.2**, digest `sha256:7e66a96e4739239070aeaf72e4c5decf0f7f682cfc725b9f7ea2b336eaba38b3`. It runs in development mode, limited to 1 GiB of container memory and a 1–5 connection database pool. These HTTP/default-credential settings are for local development only. Management port 9000 is not published; the internal readiness check uses `/health/ready`, with metrics enabled to include database health. See the official [container](https://www.keycloak.org/server/containers), [database](https://www.keycloak.org/server/db), [hostname](https://www.keycloak.org/server/hostname) and [health](https://www.keycloak.org/observability/health) guides.

## Persistent database setup

`keycloak-db-setup` is a one-shot prerequisite using the existing PostgreSQL service. It creates the `keycloak` login and `keycloak` database if absent and updates the login password from configuration. This is intentionally not a first-volume-only `/docker-entrypoint-initdb.d` hook: it works with both fresh and existing development PostgreSQL volumes. Provisioning is serialized with a database advisory lock.

The role owns its own database, has no superuser/create-role/create-database/replication/bypass-RLS privileges, and has no financial schema/table grants. PostgreSQL may allow it to connect to the wagering database through existing PUBLIC connection privileges; it still cannot read financial tables or create application database objects. Existing unexpected database ownership or elevated role privileges cause setup to stop instead of silently repurposing them.

Realm, user, client, credential and signing-key state is stored in the existing `postgres-data` volume, in the separate Keycloak database. No extra Keycloak filesystem volume is needed for this database-backed state. Application migrations remain confined to the wagering database.

Restart/recreate Keycloak without deleting data:

```powershell
docker compose restart keycloak
bun run infra:up
```

`docker compose down` preserves named volumes; `bun run infra:up` starts services using the same stored identity configuration. Do not use `down --volumes` to reset only Keycloak: the shared volume also contains development wagering data. AUTH-02 adds no destructive reset command.

Changing the bootstrap-admin environment password does **not** update an administrator already stored in Keycloak. Change existing admin credentials through Keycloak administration/recovery procedures. Changing `KEYCLOAK_DB_PASSWORD` and running `infra:up` updates the dedicated database login and recreates Keycloak with the new connection password; this briefly interrupts identity-service access. Do not edit the wagering database credentials as part of that change.

## One issuer, two network paths

Keycloak advertises its full configured public URL even when reached through the Docker service hostname. Host and container validators must compare the same issuer string; never change the expected issuer to `http://keycloak:8080` merely because validation runs in a container.

Inside a container, `localhost` identifies that container, so key fetching uses the explicit internal JWKS URL above. The public issuer remains unchanged. Compose supplies the future application issuer/audience/internal-JWKS environment values; `.env.example` supplies the host equivalents. These variables are reserved until AUTH-04 and currently do not turn on authentication. Do not follow the advertised localhost JWKS endpoint from a container or rewrite a token's issuer.

If changing the host port, set `KEYCLOAK_PORT` and `KEYCLOAK_PUBLIC_URL` together, update the host AUTH issuer/JWKS variables consistently, and recreate Keycloak. No hosts-file changes are required with the defaults.

Infrastructure startup alone creates only the bootstrap `master` realm. Test discovery at:

```powershell
Invoke-RestMethod http://localhost:8080/realms/master/.well-known/openid-configuration
```

Its issuer is `http://localhost:8080/realms/master`. `/realms/wagering` returns 404 until `bun run auth:setup` provisions it; afterward its issuer is `http://localhost:8080/realms/wagering` with the defaults. Accounts and application tokens are managed by AUTH-03, independently of this infrastructure step.

## Repeatable verification

```powershell
bun run test:auth:infra
```

The command creates a narrowly named isolated acceptance project, fresh PostgreSQL volume, random loopback ports and random temporary admin/database credentials. It checks initial readiness, database/role isolation, denied reads/writes in the migrated application database, host/container issuer consistency, internal signing-key access, setup reruns, Keycloak restart and recreation of all containers while preserving its PostgreSQL volume. A disposable probe realm supplies the persistence marker; this is not the wagering realm configuration of AUTH-03.

The test uses the bootstrap admin's `admin-cli` token solely for infrastructure verification. It does not define the human operator login flow, which remains Authorization Code with PKCE. Reports exclude passwords/tokens and are saved with local logs under ignored `.auth-infra/`. Generated containers and volumes are cleaned up; existing development services are not restarted by this test. Committed verification results are linked from [the evidence catalog](evidence/2026-12-02/README.md).

This is a separate Docker acceptance command, not part of the fast unit suite or the existing `test:system` service preflight. Real application-token/security integration follows in AUTH-07.
