# HTTP token validation (AUTH-04)

The main API now authenticates every registered route by default except `GET /health/live` and `GET /health/ready`. Wallet reads/creation, ledger/reconciliation, wagering submission, both transaction lookups and API metrics require a valid bearer access token. An immutable validated principal is attached to the request for subsequent authorization.

AUTH-05 now [enforces operation permissions, provider isolation and wallet grants](RESOURCE_AUTHORIZATION.md) after this authentication layer. A valid token alone is insufficient for protected operations. Broker trust and the complete security acceptance matrix remain AUTH-06/07.

## Local use

```powershell
bun run infra:up
bun run auth:setup
bun run dev
```

Acquire a service token or complete operator PKCE login using [the realm guide](KEYCLOAK_REALM.md). For example, in another terminal:

```powershell
$tokens = bun scripts/auth-token.ts wagering-monitor | ConvertFrom-Json
$headers = @{ Authorization = "Bearer $($tokens.access_token)" }
Invoke-RestMethod http://localhost:3000/metrics -Headers $headers
```

API metrics require the monitor permission. Use an operator-manager login for wallet creation, then explicitly grant provider access before wagering. Use an **access token**, not an ID or refresh token. Tokens are sensitive; do not commit or log command output.

Rerun `auth:setup` when updating an existing AUTH-03 environment. It now explicitly reconciles default/optional client-scope membership and includes Keycloak's `basic` scope, which supplies the operator access token's required `sub` claim. Earlier provisioning supplied roles but omitted that subject on interactive access tokens. The validator continues requiring `sub`; reacquire operator tokens after setup. Existing client IDs, realm signing keys and operator passwords are preserved by normal setup.

## Configuration

| Variable | Default / policy |
| --- | --- |
| `AUTH_ISSUER` | `${KEYCLOAK_PUBLIC_URL}/realms/wagering`, public base default `http://localhost:8080`; exact string match |
| `AUTH_AUDIENCE` | `wagering-api` |
| `AUTH_JWKS_URI` | Issuer plus `/protocol/openid-connect/certs`; host example uses localhost, regular Compose uses `http://keycloak:8080/...` |
| `AUTH_PROVIDER_CLIENTS` | Trusted JSON client-to-provider mapping, default `{"provider-a":"provider-a","provider-b":"provider-b"}` |

Environment configuration is validated at API startup. Endpoints cannot contain URL credentials, query strings, fragments or trailing slashes. HTTPS is required outside loopback and the explicit local Docker aliases `keycloak`/`test-jwks`. The latter is used only in disposable test configurations. The issuer stays identical across host/container execution; only the signing-key transport URL differs. No authentication-disable flag exists.

Provider mappings are administrator-controlled configuration and must match Keycloak's hardcoded provider claims. Reserved operator/monitor/API client IDs cannot be mapped as provider accounts, and `__internal__` is not an external provider identity. Defining a map entry does not provision a Keycloak client. Operator and monitor client IDs remain `wagering-operator` and `wagering-monitor`.

## Validation and principal

The module uses `jose` to verify RS256 signatures from the configured remote JWKS. It requires JWT header type `JWT`, the configured issuer/audience, `sub`, `exp`, `iat` and `azp`; validates expiry/not-before and a maximum token age of five minutes with five seconds of clock tolerance; and requires Keycloak's access-token `typ=Bearer`. Token/header size is bounded and duplicate Authorization headers are rejected. Unsupported algorithms, malformed credentials and signatures, wrong claims or unknown clients fail authentication.

The authorized client ID determines the caller type. Provider tokens must carry the exact configured provider ID and `caller_type=provider`. Operator/monitor tokens must carry the matching caller type and no provider ID. API role data must have the expected shape. Known permission claims inconsistent with the caller type are rejected rather than promoted. Tokens with no granted API permissions can authenticate but receive 403 from the authorization guard. Unrelated role names do not become application permissions.

The principal contains only issuer, subject, authorized client ID, caller type, optional provider ID, the known permission array and token expiry. Both object and permissions are frozen. JWT/JWKS objects and transport request types stay outside financial domain models. Request-body provider/player IDs do not alter the principal. The guard uses configured signing keys; token-supplied key URLs cannot redirect key retrieval.

## Signing-key cache and unavailable identity service

Each API process has one JWKS resolver, with a five-minute cache lifetime, a two-second key-fetch timeout, a five-second unknown-key refresh cooldown and a one-second cooldown after failed key retrieval. Concurrent fetches share the resolver's in-flight refresh.

- Known cached keys continue verifying otherwise-valid tokens while the identity service is unavailable, until the cache expires.
- Expired/invalid tokens do not become valid because a key is cached. Five-second clock tolerance applies to time claims.
- A cold or expired cache that cannot fetch trusted keys returns `503 AUTHENTICATION_UNAVAILABLE`. Stale keys are never used as an outage fallback.
- A successful fresh key set without a matching key yields `401 AUTHENTICATION_REQUIRED`. An unknown rotated key may be rejected during the five-second refresh cooldown; publish overlapping keys before switching signing keys.
- Key-service recovery allows a fresh fetch after the short failure cooldown. Malformed/unusable key-service responses fail closed with sanitized 503 responses.

The resolver does not introspect tokens or check a live user session on every request. Already-issued tokens and role changes follow the short token lifetime; immediate token revocation/introspection is outside this step. AUTH-05 separately checks current wallet grants without caching them. Public health retains its database/SQS readiness semantics and makes no identity-service call; readiness can therefore succeed while cold authentication requests return 503.

## Responses and transport boundaries

Missing or invalid authentication returns `401 AUTHENTICATION_REQUIRED`, a generic message and `WWW-Authenticate: Bearer`. Identity/key unavailability returns `503 AUTHENTICATION_UNAVAILABLE`. Denials preserve a valid correlation header or generate a safe one even though guards run before controller interceptors. Logs retain only allowlisted error codes/correlation metadata; no token, credential, raw key-fetch error or raw JWT payload is logged. Authentication failure enters no financial handler and creates no wallet/transaction/ledger/inbox/outbox/idempotency effects.

HTTP parsing/size validation occurs before Nest guards, so a malformed transport request may receive a sanitized 400/413 (or a server-level header-limit rejection) before authentication. Unknown routes retain generic 404 behavior. Component tests that boot only a financial module test that component; the main AppModule supplies the global guard.

The independent worker runtime uses the [AUTH-06 trusted SQS boundary](SQS_TRUST.md) and has no expiring HTTP-token dependency. Worker metrics remain restricted by the private network/loopback publishing policy. Live AWS IAM verification is currently deferred.

## Verification

```powershell
bun run test:system       # both local TEST_* variables and Docker; includes mandatory real Keycloak acceptance
bun run test:auth:http    # fresh real Keycloak tokens through the actual main AppModule
```

Unit tests cover claim/signature/algorithm rejection, fixed key-source selection, immutable principals, cache/outage/expiry behavior and overlapping signing-key rotation. HTTP integration checks every protected route, public health, correlation/challenge headers, duplicate credentials, valid access and zero-effect denial. [AUTH-07 real-Keycloak acceptance](SECURITY_ACCEPTANCE.md) additionally exercises actual short-lived token expiry, issuer/audience mismatches with trusted signatures, removed permissions, resource isolation, real signing-key rotation/retirement, actual Keycloak shutdown/restart and API recreation. Denial groups compare every stored financial/inbox/outbox field.

Financial regressions/runtime/stress use distinct signed operator/provider/monitor fixture identities through the normal guards. They provision explicit test-only grants; security isolation cases use fresh databases without automatic grants and deliberately mismatched identities. Host tests use local JWKS; disposable container stacks run a private JWKS fixture with an explicit issuer. `tests/auth/signing-key.pem` is a public test credential, never automatically trusted by the application. Keep fixture key/issuer configuration out of development/production deployments. Real identity-provider coverage and the [secured demo](LOCAL_DEMO.md) use fresh actual Keycloak instances; the demo installs no fixture JWKS or automatic grants.

The real-key cache-expiry case uses constructor-only short cache deadlines on the production JwtAuthenticator class; default AppModule guards retain production cache settings for HTTP rotation/outage/restart checks. These checks do not erase the recorded full-scale ST-36 backlog issue. Results and raw-report mappings are recorded in [the evidence catalog](evidence/2026-12-02/README.md).

Implementation follows the primary [jose JWT verification](https://github.com/panva/jose/blob/main/docs/jwt/verify/functions/jwtVerify.md) and [remote JWKS options](https://github.com/panva/jose/blob/main/docs/jwks/remote/interfaces/RemoteJWKSetOptions.md) documentation.
