# Authentication and authorization contract (AUTH-01)

This is the implementation baseline for AUTH-02–08. AUTH-04 [authenticates callers](JWT_AUTHENTICATION.md), and AUTH-05 [enforces this operation/resource policy](RESOURCE_AUTHORIZATION.md), with public health endpoints. AUTH-02 supplies [local infrastructure](KEYCLOAK_LOCAL.md) and AUTH-03 supplies [realm/client provisioning](KEYCLOAK_REALM.md). Broker trust and broader security acceptance remain AUTH-06/07.

## Callers and permissions

The API will accept access tokens issued by the dedicated local `wagering` realm for audience `wagering-api`. Provider integrations use client credentials. Human operators use Authorization Code with PKCE. Monitoring uses a separate service account. There is no player login or player self-service API in this phase; business `playerId` values are not Keycloak subjects.

| Caller / application role | Permissions | Resource scope |
| --- | --- | --- |
| Provider service account / `provider` | `transactions:submit`, `transactions:read`, `wallets:read` | One configured provider ID; explicitly granted wallets; own transactions only |
| Human operator / `operator-viewer` | `transactions:read`, `wallets:read`, `wallets:ledger:read` | All application wallets and transactions, including internal opening records |
| Human operator / `operator-manager` | Viewer permissions plus `wallets:create`, `wallets:reconcile` | All application wallets; creation can fund a wallet and is deliberately privileged |
| Monitoring service account / `monitor` | `metrics:read` | API metrics only |

These are API application roles, not Keycloak administration roles. No role is assigned to arbitrary registered users by default. A role's permissions do not bypass its caller type or resource restrictions. Operators cannot submit wagering operations or impersonate a provider, and providers cannot create/fund wallets, read a wallet's complete ledger, reconcile wallets or scrape API metrics. The manager role includes viewer permissions explicitly during provisioning.

Provider clients `provider-a` and `provider-b` will map to business provider IDs `provider-a` and `provider-b` respectively for development isolation checks. A provider account maps to exactly one provider ID in this phase. `__internal__` is never a provider account or an allowed external submission identity. Changing the mapping is an administrator operation, not request input or self-service profile editing.

The validated principal will contain issuer, subject, authorized client ID, caller type (`provider`, `operator` or `monitor`), application permissions and, for providers only, the configured provider ID. Application code receives these values through a small identity boundary; raw JWT/JWKS objects and Nest request types stay outside financial domain models. The Keycloak adapter must verify the expected client/caller mapping and restrict permissions to the corresponding caller type. Unmapped clients or incomplete/contradictory identities fail closed; no permissive fallback identity is allowed.

AUTH-03 must provision administrator-controlled claim mappings for this contract. Do not trust a provider ID, caller type or permission copied from HTTP bodies/headers, user-editable profile attributes, unrelated realm roles or another application's roles. Client credentials never use a human operator role. AUTH-04 defines the concrete validated principal/identity-port types when they have a runtime consumer.

## Wallet grants and transaction isolation

Wallets remain player wallets and keep their existing uniqueness by player. Do not add a single owning provider to the financial wallet: a player can use an explicitly shared wallet with multiple providers.

AUTH-05 adds `wagering.provider_wallet_access`, keyed by `(provider_id, wallet_id)` with a wallet foreign key. No grant is inferred from a player ID, transaction, prior successful request, idempotency key or possession of a UUID. Existing wallets start with no provider grants after migration. Operators retain the permission-based application access above.

The trusted `auth:wallet grant|revoke <provider> <wallet>` CLI updates access idempotently and verifies configured provider/wallet existence. There is no public grant-management endpoint. The CLI requires administrative database access, not provider credentials. Wallet creation and provider grant assignment remain separate steps; a new wallet cannot be used by a provider until granted.

A wallet grant deliberately allows that provider to see the wallet's **current shared balance** and use the wallet for its own wagers. It does not permit reading another provider's transactions or the complete ledger. Player/wallet/currency/reference business checks still apply after authorization. Operators may inspect the complete ledger and opening transactions for audit.

Every provider transaction access requires both the matching provider ID and a current wallet grant, regardless of transaction status. Revocation blocks new submissions, reads and HTTP replays once subsequent authorization checks observe it. Work already accepted durably may still finish through trusted workers, retries and outbox publication; revocation is not cancellation. Requests whose checks already passed can finish. Immediate cancellation or synchronization with administrative revocation is outside this phase.

## Endpoint policy

All routes are protected by default except the two explicitly public health routes. New routes require an explicit policy before release.

| Method and endpoint | Required permission | Additional policy |
| --- | --- | --- |
| `POST /wallets` | `wallets:create` | Operator-manager only; applies to zero and funded opening alike |
| `GET /wallets/:walletId` | `wallets:read` | Provider requires wallet grant; operator viewer/manager can read all |
| `GET /wallets/:walletId/ledger` | `wallets:ledger:read` | Operator viewer/manager only, including every page/cursor |
| `POST /wallets/:walletId/reconciliation` | `wallets:reconcile` | Operator-manager only; remains read-only and never repairs balances |
| `POST /wagering/transactions` | `transactions:submit` | Provider only; body provider ID must match principal; wallet grant required; authorize before financial processing or replay |
| `GET /wagering/transactions/:transactionId` | `transactions:read` | Provider must own the transaction's provider namespace and have its wallet grant; operators can read all, including OPENING |
| `GET /providers/:providerId/wagering/transactions/:externalTransactionId` | `transactions:read` | Provider path ID must match principal, then transaction wallet grant; operators can read all, including `__internal__` |
| `GET /health/live` | None | Public; bounded liveness response, no identity-service call |
| `GET /health/ready` | None | Public; existing sanitized dependency checks; must not expose credentials or token details |
| `GET /metrics` | `metrics:read` | Dedicated monitor account; API exporter requires a token |

The separate worker metrics listener is **network-restricted**, not a public HTTP API: publish host ports on loopback and keep container access on the trusted private application network. It has no JWT requirement in this phase. AUTH-06/07 must preserve and verify that deployment boundary. Remote/public exposure requires a protected proxy or additional authentication before deployment. API scrape clients must acquire/refresh monitor tokens; expired tokens do not get a scraper exception.

## Authentication, denial and replay ordering

1. Authenticate the access token before processing a protected handler. Validate signature, configured issuer, API audience, expiry/not-before, allowed signing algorithm and configured caller/client identity. ID tokens, refresh tokens and arbitrary bearer strings are not API access credentials. Signing keys may be cached with bounded refresh and rotation support; no signature-validation bypass is permitted.
2. Check endpoint permission and caller type before resource lookup. Validate resource identifiers without entering the financial write path. For provider submission, check the body provider ID and wallet grant before invoking the shared processing use case.
3. Resolve only the resource metadata needed to authorize lookup/replay, then check provider/wallet access before returning saved data. Request fields must never overwrite trusted principal attributes. The existing strict body parser still rejects unexpected fields.
4. Apply the existing business validations, idempotency and atomic financial processing. Identity does not replace wallet ownership, reference matching, currency, funds or database invariants.

| Condition | HTTP contract |
| --- | --- |
| Missing bearer credentials, invalid/expired/tampered token, wrong issuer/audience, invalid caller mapping | `401 AUTHENTICATION_REQUIRED`; `WWW-Authenticate: Bearer`; generic response, no token details |
| Valid identity lacks endpoint permission, permitted caller type, provider match or wallet grant | `403 ACCESS_DENIED`; generic response |
| Identity-service/key retrieval unavailable and no acceptable cached key can verify the token | `503 AUTHENTICATION_UNAVAILABLE`; no financial processing; cached trusted keys may continue verifying otherwise-valid tokens within the cache policy |
| Known valid cached key verifies a token that is expired or otherwise invalid | `401`, including during identity-service outages |
| Authorization storage unavailable | Sanitized `503 STORAGE_UNAVAILABLE`; never infer a grant or continue optimistically |

For provider wallet UUID reads, absent and ungranted wallets both return 403. For provider internal transaction UUID reads, absent and inaccessible transactions both return 403. For an external transaction lookup in the caller's own allowed provider namespace, a missing transaction returns the existing 404; an existing transaction without a wallet grant returns 403. Operators with the required permission retain existing 404 semantics. Malformed identifiers return 400 after authentication/endpoint checks. Generic denial responses disclose no original provider, wallet, player, balance, payload, result or resource-existence explanation.

Replay has exactly the same authorization requirements as first submission. Before returning a persisted result, authorization must cover its actual stored provider/wallet as well as the submitted target. A global idempotency-key collision against an inaccessible stored operation returns generic 403, not its saved outcome, payload differences or identity details. Authorized same-provider/same-wallet conflicts retain existing 409 semantics. AUTH-05 must apply these checks to normal lookup, collision reload and concurrent replay paths without weakening SQL uniqueness or leaking a result through an alternate route.

Authorization denials and authentication failures create no wallet, wager transaction, ledger, inbox, outbox, retry or idempotency reservation. Safe operational logs/counters are permitted; never log bearer tokens, passwords, client secrets or raw JWT payloads. Guard-denied requests must retain safe correlation IDs without depending on the controller handler running. Existing body/transport size limits remain in force.

## Trusted asynchronous boundary

SQS intake is reserved for trusted internal producers with broker credentials/IAM permissions. Provider Keycloak credentials grant no direct queue-write permission. Durable messages carry validated business identity and correlation metadata, never expiring bearer tokens. An internal producer is responsible for applying the provider/wallet admission policy before enqueueing newly accepted external work; the worker still performs business, inbox and idempotency validation.

LocalStack's development credentials are not a production trust boundary. [AUTH-06](SQS_TRUST.md) supplies validated IAM/queue policies, deployment instructions, local policy decision/provisioning checks and accepted-work recovery tests. Live AWS enforcement must be verified with actual deployment roles. Direct provider queue writes require authenticated ingress or separate provider-isolated queues/policies and are outside this phase. Do not reauthenticate accepted work with an initiating token that can expire before retry/recovery completes.

## Implementation acceptance examples

- Provider A with a wallet grant can submit and replay its own operation and read its saved transaction. Removing its grant blocks later HTTP reads/replays/submissions without rolling back accepted work.
- Provider B cannot read A's transaction through either lookup route or replay A's key, even when both providers have access to the same wallet. B may read the shared current balance and process B's own transactions only.
- A guessed player or wallet UUID grants no access. Existing wallets without grants remain inaccessible to providers.
- A provider cannot read full ledger history, fund wallets, reconcile, scrape API metrics or use `__internal__`. A viewer cannot create/fund wallets or submit wagers. A manager can create/fund and reconcile, but cannot submit as a provider.
- A monitor token can scrape API metrics and cannot read financial endpoints. Health remains public; worker exporter exposure stays private.
- Every denial, token failure and unavailable-authorization path leaves financial/inbox/outbox/idempotency state unchanged. Invalid/expired tokens never become accepted during a key-service outage.

AUTH-05 verifies core isolation, revocation, no-effect denial and replay races with actual guards and real Keycloak identities. AUTH-04 tests token validation and synthetic overlapping-key rotation. AUTH-06 formalizes queue trust and accepted-work continuity. [AUTH-07 acceptance](SECURITY_ACCEPTANCE.md) verifies the real rotation/outage/restart matrix; [AUTH-08](LOCAL_AUTH_SETUP.md) documents and demonstrates the secured local system.
