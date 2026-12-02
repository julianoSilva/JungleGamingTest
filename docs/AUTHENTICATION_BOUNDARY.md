# Authentication integration boundary

The phase has the [access contract](AUTHORIZATION_CONTRACT.md), [local infrastructure](KEYCLOAK_LOCAL.md), [realm/client provisioning](KEYCLOAK_REALM.md), and [AUTH-04 token validation](JWT_AUTHENTICATION.md). AppModule registers a default authentication guard for all business/metrics routes and attaches a frozen validated principal. Only the two explicitly marked health routes are public. Endpoint permissions, provider/resource access and wallet grants remain AUTH-05; a request-body providerId is not proof of access. The intermediate runtime is authenticated but does not yet enforce the full authorization contract.

## Code extension point

[AppModule](../src/app.module.ts) composes [AuthModule](../src/modules/auth/auth.module.ts) with the financial/diagnostic modules. Its global guard authenticates before handlers and idempotent replay. [WalletModule](../src/modules/wallets/wallet.module.ts) and [WagerModule](../src/modules/wagering/wager.module.ts) still construct plain use cases through ports. AUTH-05 will add operation/resource checks using the validated principal. HealthModule is public; API metrics are authenticated, with monitor-only permission enforcement still AUTH-05. Worker metrics remain private.

The concrete [AuthenticatedPrincipal](../src/modules/auth/application/principal.ts) exposes issuer/subject/client/caller type, optional provider ID, permissions and expiry. [JwtAuthenticator](../src/modules/auth/infrastructure/jwt-authenticator.ts) validates Keycloak signatures/claims and the configured caller mapping. JWT, JWKS, SDK and Nest request types remain outside financial domain models. Resource-access ports can be introduced with their AUTH-05 consumers rather than adding unused placeholder interfaces.

The AUTH sequence must enforce:

- Authentication and resource/provider permissions before submission, transaction lookups, wallet reads/creation, ledger reads, reconciliation and idempotent replay. A replay can disclose historical financial state and needs the same access checks as a fresh operation.
- Provider service-account mapping to allowed providerId values. A human operator needs an explicit resource policy; player UUID ownership alone does not establish provider access to a wallet.
- 401 for missing/invalid identity and 403 for insufficient permissions, with no financial/inbox/outbox writes on denial. Token/authorization headers must remain absent from logs.
- Health remains public. Protect API metrics with the monitor permission and keep worker metrics private; adapt authenticated API scrapes without a token-expiry exception.

Provider/wallet/reference consistency remains a domain/application requirement after guards are added. Token validation cannot replace those checks or the database invariants.

## Trusted queue boundary

[worker.ts](../src/worker.ts) composes SqsWorkerRuntime and ProcessWager independently of AppModule. SQS is currently an internal trusted transport; its envelopes still undergo strict shape, provider namespace, wallet/player/currency/reference and persistent inbox/idempotency validation. Do not attach an HTTP bearer-token requirement to queued envelopes. Broker credential/IAM policy and any future producer authorization must be designed separately from HTTP guards.

See [TASKS.md](../TASKS.md#authentication-backlog-and-execution-order) for AUTH-01 through AUTH-08. Authentication is active; the remaining authorization and queue-trust work stays explicitly separate.
