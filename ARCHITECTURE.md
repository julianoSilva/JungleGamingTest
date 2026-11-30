# Architecture decisions

## Boundaries

Domain classes contain financial rules without NestJS or persistence imports. Application use cases coordinate domain operations through ports. Infrastructure implements PostgreSQL/MikroORM and SQS adapters. HTTP and queue entry points will share one transaction-processing use case. The API and worker run as separate processes.

## Planned financial design

- Use immutable Money backed by decimal.js, fixed two-decimal strings at boundaries, and exact PostgreSQL numeric columns. Reject invalid precision rather than silently rounding input. Begin with BRL while preserving currency validation.
- Use MikroORM 6 EntitySchema mappings for flat persistence records, avoiding decorators in the domain and unnecessary object graphs. `createOrm()` owns connection initialization; use cases will own forked EntityManagers and SQL transactions. Use parameterized pg queries for infrastructure health and explicit versioned SQL migrations.
- Lock the affected wallet row inside a SQL transaction. Locking and constraint ordering must be consistent across transaction processing, reversals, and reference retries. Different wallets remain independent.
- Commit wallet changes, immutable ledger entries, transaction outcome, inbox record when applicable, and integration events together. Outbox publication occurs only after commit.
- Persist canonical business-payload hashes and original results for idempotency. Database uniqueness, reversal constraints, ledger immutability, and nonnegative balances remain mandatory.
- Integration events use a separate `wager-events.fifo` queue. Downstream consumers must deduplicate stable event IDs because publication is at-least-once.
- Workers will claim durable work with bounded leases or database locking; no in-memory guarantee is sufficient across instances.

Models, mappings, the financial schema, and the wallet HTTP use cases are implemented and tested. Wager locking/orchestration, persistent replay, workers, and transaction API processing remain future work; multi-instance wagering correctness is not yet claimed.

## Model and schema decisions

- Five tables: wallets, wager transactions, immutable ledger entries, inbox messages, and outbox messages. There are no user, password, or authentication tables. Players are external UUIDs; provider identifiers are external strings.
- Money uses a private decimal.js constructor configured to 50 significant digits, exceeding NUMERIC(20,2) storage capacity. Input accepts plain nonnegative decimals with up to two places and serializes exactly two; no rounding is performed. Arithmetic may produce negative differences, while opening funds and movements may not be negative. The model accepts ISO-4217 currencies available in the runtime; mixed currencies fail. API restriction to BRL can be added at the input boundary.
- Non-LOSS operations require positive amounts. LOSS requires zero, records an outcome, creates no ledger, and does not change wallet version. Opening at zero produces neither OPENING nor ledger; positive opening funds require both within the creating SQL transaction. The wallet starts at version 1 regardless of opening funds.
- Only PENDING and PENDING_REFERENCE are mutable. They can reach PROCESSED, REJECTED, or FAILED; PENDING_REFERENCE cannot return to PENDING. References supplied on WIN or LOSS must be resolved and validated like reversal references. BET and OPENING do not accept references. Rehydration reconstructs state without rerunning transitions.
- REFUND targets a processed BET. ROLLBACK targets a processed BET, WIN, or REFUND. Provider, player, wallet, currency, round, external reference ID, and reversal amount must match. Missing/nonterminal references wait; terminal unsuccessful references will be rejected by the future use case. Successful reversal uniqueness is per reference and reversal kind, as specified: a REFUND and ROLLBACK can each target the same BET once. Reversing a ROLLBACK and partial reversals are excluded.
- Database constraints enforce wallet uniqueness, nonnegative finite balances, exact monetary storage, transaction/inbox uniqueness, reversal uniqueness, identity ownership, ledger arithmetic, immutable ledger entries (including TRUNCATE), and terminal transaction immutability. Deferred triggers check that processed financial transactions have matching ledger entries and each materialized balance equals its ledger sum at commit. All these checks are scoped to wallet IDs; there is no global wallet lock.
- The initial deferred balance check scans the affected wallet's ledger. This favors a transparent correctness baseline and may be expensive for long-lived wallets. Benchmark before introducing a more incremental invariant mechanism. Per-entry before/after snapshots must additionally be produced in order under the wallet lock by the future application use case.
- Database mappings keep amounts as strings; Money hydration explicitly combines amount and currency. Version is not marked as an ORM-managed version field, because only balance movements may increment it. SQL is authoritative; schema auto-generation would omit custom database protections.
- New-record mappers initialize retry/result/lease metadata. Updating loaded transactions or outbox rows must preserve that metadata rather than recreating records through the insert mappers.

## Failure codes

DomainError exposes stable codes: INVALID_MONEY, CURRENCY_MISMATCH, INSUFFICIENT_FUNDS, REVERSAL_INSUFFICIENT_FUNDS, INVALID_TRANSACTION, INVALID_TRANSACTION_STATE, REFERENCE_MISMATCH, REFERENCE_NOT_PROCESSED, REFERENCE_EXPIRED, ALREADY_REVERSED, IDEMPOTENCY_CONFLICT, and PERMANENT_INFRASTRUCTURE_FAILURE. Input errors and invalid state transitions are not automatically persisted as business rejections. Final HTTP mapping and infrastructure error classification will be defined alongside the application use case.

## Wallet application boundary

The plain WalletService depends on a narrow WalletStore port; the PostgreSQL adapter owns the MikroORM transaction. Nest modules construct these classes explicitly, and PersistenceModule owns connection shutdown. Authentication stays deferred with no user/password tables.

Funded creation commits the wallet at version 1, processed internal OPENING, credit ledger, and WagerTransactionProcessed/WalletBalanceChanged outbox events together. Zero funding creates only a wallet. Internal opening IDs use the reserved `__internal__` provider and `internal:opening:<walletId>` idempotency namespace; the future provider input boundary must reject that provider namespace. Publication is still deferred to the outbox worker.

The database unique constraint resolves creation races into one success and 409 conflicts. No application read-before-insert check is used. Tests inject an outbox insertion failure to prove the entire opening rolls back, and a transient SQL failure to verify 503 classification. Unexpected failures return 500; logs expose only error codes, never SQL parameters.

The wallet endpoints validate UUIDs, decimal-string money, supported currency (BRL), unexpected fields, cursor shape, and bounded page size. Existing wallet reads return 200, creation 201, invalid input/cursor 400, missing wallet 404, duplicate wallet 409, temporary storage failure 503, and unexpected storage failure 500. Application errors remain independent of HTTP and carry stable machine-readable codes.

Ledger pagination uses an opaque versioned base64url cursor containing wallet/entry IDs. It is validated and scoped to the requested wallet, not an authorization token. Entries are ordered by `(created_at, id)`. The adapter resolves the cursor timestamp through a database subquery to preserve PostgreSQL microseconds; converting it to JavaScript Date would skip or repeat entries. Ledger immutability keeps existing cursor anchors stable. New entries are visible between pages; no frozen read snapshot is promised across requests.

## Authentication

External identity-provider integration is deferred as permitted by the challenge. Add a ProviderIdentityPort at the application boundary. Provider identity and reference ownership still require domain validation. Health endpoints remain public; queue transport is internal and trusted.

## Decisions still required

Before application processing, finalize canonical hash normalization, HTTP status mappings, reference TTL/backoff, and operational recovery for permanently failed messages. The database reserves a globally unique idempotency key plus a unique (provider, external transaction ID) pair; the header remains the source of truth and provider-prefixed keys are recommended. Persisted original results are reserved in the transaction result JSONB column. Outbox retry starts at one second, doubles, and caps at five minutes; publication claims and jitter will be added with the worker. No business endpoints are exposed until their contracts are defined.
