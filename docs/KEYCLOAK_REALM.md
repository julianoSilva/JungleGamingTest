# Local realm and clients (AUTH-03)

AUTH-03 provisions tokens for the [AUTH-01 contract](AUTHORIZATION_CONTRACT.md). [AUTH-04 validates them](JWT_AUTHENTICATION.md) and [AUTH-05 enforces permissions/resource access](RESOURCE_AUTHORIZATION.md). Realm provisioning itself never grants access to a wallet; use the trusted grant CLI after wallet creation.

## Fresh setup and configuration updates

```powershell
bun run infra:up
bun run auth:setup
```

The setup command uses the configured local bootstrap administrator via the Admin REST API. The default admin transport is `KEYCLOAK_PUBLIC_URL` (`http://localhost:8080`); optional `KEYCLOAK_ADMIN_URL` can select a different local transport, for example `http://keycloak:8080` inside the private Docker network. Provisioning rejects nonlocal targets, embedded URL credentials, query strings and alternate URL paths. This command is a local development administration tool, not an application endpoint or a production deployment procedure.

The declarative configuration is in [infra/keycloak/realm.ts](../infra/keycloak/realm.ts); the reconciler is [provision-keycloak.ts](../scripts/lib/provision-keycloak.ts). Re-running setup updates managed realm settings, client settings/secrets/mappers, permission/composite definitions, client role scopes, service-account API roles and the two named development operators' API roles. It preserves client/user IDs, realm signing keys, unrelated clients/users and existing operator passwords. It repairs managed identity-claim and API-role drift. Existing realms or named clients without the expected management marker are refused rather than silently adopted.

Setup is not transactional across the identity server. Reconciliation temporarily removes/replaces managed mappings; run updates while local clients are idle. A failed run exits nonzero without deleting the realm; correct the configuration/credentials and rerun. Do not manually edit managed settings expecting them to survive the next setup. Unrelated realm/account administration is not reconciled.

## Clients and local credentials

| Client or username | Purpose | Local credential setting / default |
| --- | --- | --- |
| `wagering-api` | API audience and application role namespace; no interactive or service-account token grant | No login secret needed |
| `provider-a` | Client credentials, business provider ID `provider-a` | `KEYCLOAK_PROVIDER_A_SECRET=provider-a-local` |
| `provider-b` | Client credentials, business provider ID `provider-b` | `KEYCLOAK_PROVIDER_B_SECRET=provider-b-local` |
| `wagering-monitor` | Client credentials, API metrics only | `KEYCLOAK_MONITOR_SECRET=monitor-local` |
| `wagering-operator` | Public client; Authorization Code with mandatory S256 PKCE | No client secret; exact configured redirect URI |
| `operator-viewer` | Development human viewer account | `KEYCLOAK_VIEWER_PASSWORD=viewer-local` |
| `operator-manager` | Development human manager account | `KEYCLOAK_MANAGER_PASSWORD=manager-local` |

These credentials are deliberately local fixtures. Add overrides to the ignored `.env` using `.env.example` as reference; never commit real secrets. Changing a provider/monitor secret and rerunning setup updates the configured client secret. Existing access tokens remain usable until expiry under the later validation policy; changing a secret does not recall already issued JWTs.

Operator password variables apply when accounts are first created. To deliberately reset both existing local operator passwords to the configured values:

```powershell
bun run auth:setup --reset-local-passwords
```

Normal reruns preserve passwords changed through Keycloak. The two development account profiles and their application-role assignments are managed. Changing bootstrap-admin credentials follows [AUTH-02 guidance](KEYCLOAK_LOCAL.md), not this reset flag. There is no realm-delete/reset shortcut.

## Claims and role scopes

Access tokens use issuer `http://localhost:8080/realms/wagering` with the defaults, audience `wagering-api`, RS256 signatures and a five-minute lifetime. The actual public issuer follows Keycloak's configured public URL. API roles are in `resource_access.wagering-api.roles`; aggregate roles expand to the permission roles defined in AUTH-01:

- Provider: `transactions:submit`, `transactions:read`, `wallets:read`.
- Operator viewer: `transactions:read`, `wallets:read`, `wallets:ledger:read`.
- Operator manager: viewer permissions plus `wallets:create`, `wallets:reconcile`.
- Monitor: `metrics:read` only.

Every calling client has full role scope disabled and explicit scope mappings for its own application roles. Default client scopes are `basic` (required operator access-token subject) and `roles`; optional scopes are removed from managed clients. Setup reconciles these memberships explicitly because updating the client representation alone does not update existing scope assignments. Rerun setup and reacquire operator tokens when updating an earlier AUTH-03 environment. The manager explicitly includes the viewer role. API roles are not Keycloak administration roles; new users receive none automatically. Registration, implicit flow and direct password grants are disabled for application clients. Provider/monitor clients cannot use the interactive flow; the operator client cannot use client credentials.

Administrator-controlled client protocol mappers add `caller_type` (`provider`, `operator`, `monitor`) and, on provider clients only, `provider_id`. Provider IDs are fixed per client. Request parameters and user-editable attributes are not used as identity or permission sources. Only access tokens receive these identity mappings and the API audience; an operator ID token targets `wagering-operator` and is not an API credential. The later JWT adapter must also validate authorized client/caller associations, not only read these claims.

The operator client allows exactly `KEYCLOAK_OPERATOR_REDIRECT_URI`, default `http://127.0.0.1:8400/callback`; no wildcard/query/fragment redirect is accepted by setup. If the port is occupied, configure another loopback `/callback` URL and rerun setup before login. The CLI uses one random state and S256 verifier per login and a three-minute local callback deadline. Tokens are sensitive and are not saved automatically.

## Acquire tokens

For a provider or monitor:

```powershell
$tokens = bun scripts/auth-token.ts provider-a | ConvertFrom-Json
# Other clients: provider-b, wagering-monitor
```

For an operator:

```powershell
$tokens = bun scripts/auth-login.ts | ConvertFrom-Json
```

Open the URL printed to the terminal, sign in on Keycloak's hosted page as the chosen operator, and let the browser return to the exact local callback. The CLI exchanges the authorization code using S256 PKCE; it does not collect the operator password. Keep the callback listener's terminal running until completion. `bun run auth:token provider-a` and `bun run auth:login` are equivalent commands. Output is a token response (including any refresh/ID token issued), so do not log, commit or paste it into reports.

API callers send `$tokens.access_token` as `Authorization: Bearer ...`. AUTH-04 validates identity; AUTH-05 enforces the declared permissions, namespace and wallet grant on each operation/replay. Health remains public. See the [AUTH-07 real-identity security matrix](SECURITY_ACCEPTANCE.md) for rotation, outage, restart and isolation checks.

## Verification and references

```powershell
bun run test:auth:realm
```

This creates fresh isolated Keycloak/PostgreSQL services with random credentials and ports. It verifies signed access-token claims and exact permissions for all caller types, real hosted operator S256 login, denied grant/identity-escalation attempts, managed-state reconciliation and password/secret update behavior, then container recreation. Only sanitized client/permission summaries are retained; no passwords or token values are written to its report. Temporary resources are cleaned up; the development realm remains intact. Local reports/logs are under `.auth-infra/`; committed results appear in [the evidence catalog](evidence/2026-12-02/README.md).

Protocol behavior and provisioning follow the official [Keycloak Admin REST API](https://www.keycloak.org/docs-api/latest/rest-api/), [OIDC application guide](https://www.keycloak.org/securing-apps/oidc-layers), and [protocol mapper reference](https://www.keycloak.org/admin-api/protocol-mappers). [AUTH-07 acceptance](SECURITY_ACCEPTANCE.md) separately checks real application authentication/isolation, signing-key rotation, restart and unavailable-key behavior; this standalone realm test does not replace that coverage.
