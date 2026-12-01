# Deferred authentication boundary

Authentication remains a separate phase after MVP-12. There is no Keycloak container, token validation, guard, permission enforcement, user/password table or authenticated principal in the current runtime. The local HTTP API, including wallet/transaction reads, reconciliation and metrics, is callable without a token. A providerId in a request is business identity supplied by the caller, not proof of authorization.

## Code extension point

[AppModule](../src/app.module.ts) explicitly marks the composition boundary. [WalletModule](../src/modules/wallets/wallet.module.ts) and [WagerModule](../src/modules/wagering/wager.module.ts) register the controllers and construct plain use cases through ports. Future HTTP guards belong before those controller handlers. HealthModule is separate and must stay public. Metrics access requires an explicit AUTH-01 policy.

The intended ProviderIdentityPort is a future application-facing identity contract, implemented by an infrastructure adapter for self-hosted Keycloak. It will expose a validated caller identity/provider association and permissions without leaking JWT, JWKS, SDK or Nest request types into financial domain objects. Its exact methods and caller/resource policy will be agreed in AUTH-01 before implementation. The current code marker deliberately creates no permissive placeholder identity or unused interface.

The AUTH sequence must enforce:

- Authentication and resource/provider permissions before submission, transaction lookups, wallet reads/creation, ledger reads, reconciliation and idempotent replay. A replay can disclose historical financial state and needs the same access checks as a fresh operation.
- Provider service-account mapping to allowed providerId values. A human operator needs an explicit resource policy; player UUID ownership alone does not establish provider access to a wallet.
- 401 for missing/invalid identity and 403 for insufficient permissions, with no financial/inbox/outbox writes on denial. Token/authorization headers must remain absent from logs.
- Health remains public. Decide how API/worker metrics are protected or network-restricted without breaking scrapes.

Provider/wallet/reference consistency remains a domain/application requirement after guards are added. Token validation cannot replace those checks or the database invariants.

## Trusted queue boundary

[worker.ts](../src/worker.ts) composes SqsWorkerRuntime and ProcessWager independently of AppModule. SQS is currently an internal trusted transport; its envelopes still undergo strict shape, provider namespace, wallet/player/currency/reference and persistent inbox/idempotency validation. Do not attach an HTTP bearer-token requirement to queued envelopes. Broker credential/IAM policy and any future producer authorization must be designed separately from HTTP guards.

See [TASKS.md](../TASKS.md#authentication-backlog-and-execution-order) for AUTH-01 through AUTH-08. MVP-12.4 records the boundary and existing behavior; it does not start the AUTH implementation.
