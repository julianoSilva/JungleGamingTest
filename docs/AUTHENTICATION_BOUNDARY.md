# Authentication integration boundary

The phase has the [access contract](AUTHORIZATION_CONTRACT.md), [local infrastructure](KEYCLOAK_LOCAL.md), [realm/client provisioning](KEYCLOAK_REALM.md), [token validation](JWT_AUTHENTICATION.md), [permissions/resource access](RESOURCE_AUTHORIZATION.md) and [worker/SQS trust policies](SQS_TRUST.md). AppModule applies authentication then explicit route policies, provider/wallet grants and transaction isolation. Only the two health routes are public. Authenticated routes without a policy fail closed. A request-body providerId never overrides trusted identity. [AUTH-07 security acceptance](SECURITY_ACCEPTANCE.md) is required by test:system. Live AWS IAM verification is explicitly deferred at the user's request.

## Code extension point

[AppModule](../src/app.module.ts) composes [AuthModule](../src/modules/auth/auth.module.ts) with financial/diagnostic modules. Global guards authenticate then authorize before handlers. [WalletModule](../src/modules/wallets/wallet.module.ts) and [WagerModule](../src/modules/wagering/wager.module.ts) still construct plain use cases through ports. A small callback authorizes actual stored transaction metadata before replay/conflict resolution, including collision reload. HealthModule is public; API metrics require monitor permissions. Worker metrics remain private.

The concrete [AuthenticatedPrincipal](../src/modules/auth/application/principal.ts) exposes issuer/subject/client/caller type, optional provider ID, permissions and expiry. [JwtAuthenticator](../src/modules/auth/infrastructure/jwt-authenticator.ts) validates Keycloak signatures/claims and the configured caller mapping. JWT, JWKS, SDK and Nest request types remain outside financial domain models. Resource-access ports can be introduced with their AUTH-05 consumers rather than adding unused placeholder interfaces.

The AUTH sequence must enforce:

- Authentication and resource/provider permissions before submission, transaction lookups, wallet reads/creation, ledger reads, reconciliation and idempotent replay. A replay can disclose historical financial state and needs the same access checks as a fresh operation.
- Provider service-account mapping to allowed providerId values. A human operator needs an explicit resource policy; player UUID ownership alone does not establish provider access to a wallet.
- 401 for missing/invalid identity and 403 for insufficient permissions, with no financial/inbox/outbox writes on denial. Token/authorization headers must remain absent from logs.
- Health remains public. Protect API metrics with the monitor permission and keep worker metrics private; adapt authenticated API scrapes without a token-expiry exception.

Provider/wallet/reference consistency remains a domain/application requirement after guards are added. Token validation cannot replace those checks or the database invariants.

## Trusted queue boundary

[worker.ts](../src/worker.ts) composes SqsWorkerRuntime and ProcessWager independently of AppModule. [AUTH-06 queue policies](SQS_TRUST.md) restrict input writes to internal producer/deployment roles, consumption to worker/deployment roles, and administration to deployment. AWS clients use the SDK credential chain; expiring HTTP credentials never enter durable envelopes. LocalStack is an explicitly private development transport and does not establish IAM enforcement. Direct external-provider queue access is unsupported. Accepted work survives token expiry and later grant revocation; new admissions require current authorization. Envelopes retain strict shape, provider namespace, wallet/player/currency/reference and persistent inbox/idempotency validation.

See [TASKS.md](../TASKS.md#authentication-backlog-and-execution-order) for AUTH-01 through AUTH-08. Authentication, resource authorization and queue trust are implemented. [AUTH-08 setup](LOCAL_AUTH_SETUP.md) and the [secured demo](LOCAL_DEMO.md) cover local startup and persistence.
