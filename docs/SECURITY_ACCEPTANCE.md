# Authentication and isolation acceptance (AUTH-07)

Run the complete financial and authentication acceptance from the repository root:

```powershell
bun run test:system
```

`test:system` creates isolated container services, runs strict TypeScript/all discovered tests in a container, real-Keycloak multi-instance container runtime acceptance, then `test:auth:http`. No TEST_* settings or pre-existing development services are required. Any failed stage exits unsuccessfully; real Keycloak verification is not optional or silently skipped. Docker Desktop with Linux containers is required. The Keycloak stage creates its own PostgreSQL/Keycloak containers, random host ports, credentials and fresh realm; it does not reset the development realm or database. It removes only its generated project and volumes on completion. Stages run sequentially to limit local resource contention.

Use `bun run test:auth:http` for focused real-Keycloak HTTP acceptance without rerunning the financial suite. The source is [test-auth-http.ts](../scripts/test-auth-http.ts); disposable-realm mutations are isolated in [keycloak-security.ts](../tests/auth/keycloak-security.ts).

## Coverage and evidence

| Boundary | Coverage |
| --- | --- |
| Authentication | All eight business/metrics routes reject missing credentials; real provider/monitor/hosted-PKCE operator tokens reach permitted handlers |
| Invalid credentials | Real ID tokens, tampered signatures, an actually expired short-lived Keycloak access token, and issuer/audience mismatches return generic 401 |
| Issuer/audience tests | A real correctly signed access token is sent to fresh actual AppModule instances configured with a different expected issuer or audience, while retaining the genuine trusted JWKS source; these are verifier mismatch checks, not edited token claims |
| Permissions | Real caller types cannot impersonate each other; viewer cannot fund; monitor cannot inspect finances; a newly minted real provider token with its application roles removed receives 403 |
| Resources | Explicit wallet grants are required; two providers may share a balance but never each other's transaction lookups or saved global-key outcomes; body impersonation and wallet existence disclosure are denied |
| Revocation | Revoking the grant immediately blocks HTTP wallet reads, both lookup routes and exact replay; restoring it restores access |
| No effects | Every denial group compares all stored wallet, transaction, ledger, inbox and outbox fields, including balances, versions, hashes, results and timestamps; row-count-only checks are insufficient |
| Rotation | Real Keycloak generates a new higher-priority RSA key; production HTTP JWKS refresh accepts new-key tokens after its normal cooldown while overlapping old-key tokens remain valid |
| Key retirement | The old provider component is removed; a fresh API rejects its token and accepts the current key. An already trusted warm cache retains the old key only within its documented lifetime |
| Outage | Known cached keys work during proxy outage and actual Keycloak shutdown; cold APIs return sanitized 503 with no effects; public health stays independent |
| Cache expiry | The real JwtAuthenticator and real Keycloak JWKS are exercised with constructor-only short cache deadlines to prove stale keys are not an outage fallback; this does not change production configuration |
| Restarts | Keycloak restart retains the rotated key and client configuration. Recreating the AppModule reloads current keys and grants, preserves exact replay without writes, and rejects the retired key |

The complete discovered suite additionally covers malformed/missing claims, future/not-before/expired tokens, wrong algorithms, unknown keys, malformed key-service responses, duplicate credentials, default-deny undeclared routes, provider isolation, grant-storage failure, and deterministic post-lock/unique-collision replay races. Those cases use explicit signed fixtures through normal guards; the separate Keycloak stage supplies real identity-provider coverage.

The short-lived token is issued by Keycloak with a temporary per-client lifetime, then the client setting is restored. The test waits beyond the token's real expiration plus the production five-second tolerance. It never edits a token's expiration or disables verification. Signing-key rotation follows the [Keycloak administration model](https://www.keycloak.org/docs/latest/server_admin/index.html#_keys): higher-priority keys sign new tokens while old keys overlap until retirement. No realm private keys are exported.

Reports retain check names, status, timestamps, key-request counts and final fixture row counts. They retain no bearer tokens, ID tokens, passwords, client secrets or private keys. Detailed stored-state snapshots are compared in memory and not placed in the success report. Generated reports and container logs live in `.auth-infra/`; checked-in source/report hashes and summaries live under [the evidence catalog](evidence/2026-12-02/README.md).

## Scope

Production JWKS cache age remains five minutes, unknown-key refresh cooldown five seconds, key-fetch timeout two seconds and failed-fetch cooldown one second. A warm cache is not immediate signing-key revocation: retirement becomes visible after refresh, cache expiry or API recreation. Token/role revocation likewise follows the short access-token lifetime; current wallet grants are checked independently without caching. This acceptance does not introduce introspection, stale-cache fallback or authentication bypasses.

Live AWS IAM verification is explicitly deferred at the user's request. Local SQS policy/transport checks remain covered by AUTH-06, without a claim of AWS enforcement. Full-scale ST-36 is also still deferred. [AUTH-08](LOCAL_AUTH_SETUP.md) supplies the separate fresh-clone walkthrough and [real-Keycloak demo](LOCAL_DEMO.md).
