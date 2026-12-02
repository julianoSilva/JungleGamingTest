# Authentication integration boundary

The authentication phase has the [AUTH-01 access contract](AUTHORIZATION_CONTRACT.md), [AUTH-02 local infrastructure](KEYCLOAK_LOCAL.md), and [AUTH-03 managed realm/clients and token acquisition](KEYCLOAK_REALM.md). Keycloak issues scoped application tokens, but runtime token validation, guards, permission enforcement and an authenticated principal are not implemented yet. The local HTTP API, including wallet/transaction reads, reconciliation and metrics, is callable without a token. A providerId in a request is business identity supplied by the caller, not proof of authorization. AUTH-04 token validation is next; do not treat the current wagering runtime as secured.

## Code extension point

[AppModule](../src/app.module.ts) explicitly marks the composition boundary. [WalletModule](../src/modules/wallets/wallet.module.ts) and [WagerModule](../src/modules/wagering/wager.module.ts) register the controllers and construct plain use cases through ports. Future HTTP guards belong before those controller handlers. HealthModule is separate and must stay public. AUTH-01 requires a monitor identity for API metrics and network restriction for the separate worker exporter.

The intended ProviderIdentityPort is a future application-facing identity contract, implemented by an infrastructure adapter for self-hosted Keycloak. It will expose a validated caller identity/provider association and permissions without leaking JWT, JWKS, SDK or Nest request types into financial domain objects. AUTH-01 defines the principal's semantics and caller/resource policy; concrete methods/types follow with their runtime consumers in AUTH-04/05. The current code marker deliberately creates no permissive placeholder identity or unused interface.

The AUTH sequence must enforce:

- Authentication and resource/provider permissions before submission, transaction lookups, wallet reads/creation, ledger reads, reconciliation and idempotent replay. A replay can disclose historical financial state and needs the same access checks as a fresh operation.
- Provider service-account mapping to allowed providerId values. A human operator needs an explicit resource policy; player UUID ownership alone does not establish provider access to a wallet.
- 401 for missing/invalid identity and 403 for insufficient permissions, with no financial/inbox/outbox writes on denial. Token/authorization headers must remain absent from logs.
- Health remains public. Protect API metrics with the monitor permission and keep worker metrics private; adapt authenticated API scrapes without a token-expiry exception.

Provider/wallet/reference consistency remains a domain/application requirement after guards are added. Token validation cannot replace those checks or the database invariants.

## Trusted queue boundary

[worker.ts](../src/worker.ts) composes SqsWorkerRuntime and ProcessWager independently of AppModule. SQS is currently an internal trusted transport; its envelopes still undergo strict shape, provider namespace, wallet/player/currency/reference and persistent inbox/idempotency validation. Do not attach an HTTP bearer-token requirement to queued envelopes. Broker credential/IAM policy and any future producer authorization must be designed separately from HTTP guards.

See [TASKS.md](../TASKS.md#authentication-backlog-and-execution-order) for AUTH-01 through AUTH-08. MVP-12.4 originally recorded this extension point; AUTH-01 now fixes the intended access policy, with enforcement still pending.
