# HTTP permissions and resource access (AUTH-05)

AUTH-05 enforces the [AUTH-01 endpoint policy](AUTHORIZATION_CONTRACT.md) after [JWT authentication](JWT_AUTHENTICATION.md). Every business/metrics handler declares its required permission and permitted caller types. Authenticated routes without an explicit access policy fail closed. Health endpoints remain public.

Operators can inspect all application wallets/transactions with their granted permissions, including internal opening records. Only an operator-manager can create/fund wallets or reconcile them. Providers can submit their own wagering operations, read explicitly granted shared balances and read their own transactions. They cannot create/fund wallets, inspect the complete ledger, reconcile or scrape metrics. Monitoring credentials are limited to API metrics. Human operators cannot submit as a provider.

## Provider-wallet grants

Migration `0004_provider_wallet_access` adds a separate association with primary key `(provider_id, wallet_id)`, grant timestamp and wallet foreign key. It changes no wallet ownership, balance, ledger, transaction hash or business provider namespace. Existing and newly created wallets have **no provider access by default**. A player UUID, known wallet ID or previous transaction never implies a grant.

Apply migrations and administer access from the repository root:

```powershell
bun run db:migrate
bun run auth:wallet grant provider-a <wallet-uuid>
bun run auth:wallet revoke provider-a <wallet-uuid>
```

This is a trusted local administrative CLI using the configured application database credentials, not a public grant-management endpoint. It validates the local database target, action, configured provider mapping and wallet existence. Database URL query overrides are rejected. Provider configuration comes from `AUTH_PROVIDER_CLIENTS`; the CLI does not infer a provider from user input or query live Keycloak client state. Configuring a provider requires matching identity-provider/client configuration as described in the JWT guide.

Grant/revoke is idempotent: repeated grants preserve the original timestamp; repeated revocations succeed without financial changes. An unknown provider or absent wallet is rejected. The command uses a short transaction and wallet key-share lock to validate existence; a busy wallet can cause a bounded timeout rather than an unbounded administrative wait. There is no bulk automatic backfill and no provider permission to invoke this administrative path.

A wallet may be granted to both providers. Both then deliberately see its current shared balance and can submit their own operations. Neither receives the other's transaction history, full ledger or internal opening records. Operators retain the complete audit view.

## Enforcement and replay

The global authorization guard checks permission and caller type before resource lookup. Provider wallet reads/submissions require a current database grant; submission provider identity must equal the trusted principal's provider. Transaction UUID lookup checks only stored provider/wallet metadata before the financial reader can serialize a result. The external lookup first checks the provider namespace, then the transaction wallet grant. Resource identity remains immutable under the existing database invariants.

The wagering execution context carries a small trusted `authorizeExisting` callback from the HTTP controller. It contains no JWT/Keycloak/Nest types in the financial model. The PostgreSQL adapter invokes it on the actual stored resource **before** payload-conflict handling or saved-result serialization:

- On the initial key/external-identity lookup.
- After obtaining the wallet lock, if a winner appeared while waiting.
- On a fresh collision-resolution transaction after a unique-index loser rolls back.

This closes the gap where admission initially passed but a different provider/wallet later won the same global idempotency key. Both target and actual stored resource must be accessible. An inaccessible winner returns generic 403; same-provider/accessible-wallet replay retains the saved historical result, and authorized identity/payload conflicts retain 409. SQL uniqueness, financial row locks and transaction atomicity are unchanged.

Authorization reads use an independent pool of at most four connections with two-second connection/query/statement deadlines. A replay check therefore cannot deadlock waiting for another connection from its own saturated financial pool. Grants are queried fresh rather than cached. Authorization-storage errors return sanitized 503 and never infer access.

Revocation blocks subsequent HTTP submission, reads and replay once their checks observe it. Requests whose checks already passed can finish. Accepted SQS work, reference continuation and outbox publication do not depend on the initiating token or current HTTP grant; this phase does not cancel accepted financial work. SQS remains a trusted internal transport; producer/IAM admission is the separate AUTH-06 task.

## Errors and disclosure

- Missing/invalid identity: existing `401 AUTHENTICATION_REQUIRED` behavior.
- Authenticated caller without operation permission, caller type, provider match or wallet grant: `403 ACCESS_DENIED`, message `Access denied`.
- Absent and inaccessible provider wallet UUIDs or internal transaction UUIDs both yield generic 403.
- Missing external transactions within the caller's own provider namespace retain 404; an existing inaccessible wallet returns 403.
- Privileged operators retain normal 404 semantics. Malformed identifiers return 400 after authentication/endpoint checks. Reserved internal submission identity is forbidden with 403.
- Authorization storage unavailable: `503 STORAGE_UNAVAILABLE`, with no query/connection detail. Correlation headers remain available on denial.

Denied requests reserve no idempotency identity and leave no committed wallet, wager, ledger, inbox, outbox or retry effects. A unique-index loser can attempt SQL internally but rolls back completely before the authorized collision check. Operational logs/counters may record sanitized denials without tokens, amounts or stored outcomes.

## Verification

`tests/integration/authorization.test.ts` boots the actual global guards without automatic wallet grants. It checks permission denials, shared-wallet isolation, grant/revoke idempotence, revoked replay, guessed IDs, internal openings, same-provider inaccessible stored wallets, authorization-store outages, migration rollback/reapply and routes missing policy metadata. Deterministic database/ORM checkpoints verify both post-wallet-lock and unique-collision recovery races, comparing committed financial row counts before/after denied losers.

`bun run test:auth:http` uses real fresh Keycloak provider/monitor/PKCE operator identities, explicit grants, shared-wallet transaction isolation, revocation, permission denial, and signing-key outage/recovery. The financial/runtime/demo/stress fixtures use separate signed caller identities and explicit disposable grants; they do not disable guards. Their administrative fixture grant trigger exists only in generated test databases/stacks, never in an application migration or production API.

The schema rollback test now reverses newer dependent migrations before removing financial tables. Logging cases use independent database/queue fixtures, avoiding timing dependence on old cases' unpublished events without increasing deadlines. Full-profile ST-36 capacity findings remain deferred. See [AUTH-06 queue trust](SQS_TRUST.md) and the [AUTH-07 security matrix](SECURITY_ACCEPTANCE.md) for broker and real signing-key rotation/isolation/outage verification.
