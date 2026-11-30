# Architecture decisions

## Boundaries

Domain classes contain financial rules without NestJS or persistence imports. Application use cases coordinate domain operations through ports. Infrastructure implements PostgreSQL/MikroORM and SQS adapters. HTTP and queue entry points will share one transaction-processing use case. The API and worker run as separate processes.

## Planned financial design

- Use immutable Money backed by decimal.js, fixed two-decimal strings at boundaries, and exact PostgreSQL numeric columns. Reject invalid precision rather than silently rounding input. Begin with BRL while preserving currency validation.
- Use MikroORM 6 for financial entity mappings and transaction coordination. It is declared as a dependency but not wired until entities exist. Use parameterized pg queries for infrastructure health and explicit versioned SQL migrations.
- Lock the affected wallet row inside a SQL transaction. Locking and constraint ordering must be consistent across transaction processing, reversals, and reference retries. Different wallets remain independent.
- Commit wallet changes, immutable ledger entries, transaction outcome, inbox record when applicable, and integration events together. Outbox publication occurs only after commit.
- Persist canonical business-payload hashes and original results for idempotency. Database uniqueness, reversal constraints, ledger immutability, and nonnegative balances remain mandatory.
- Integration events use a separate `wager-events.fifo` queue. Downstream consumers must deduplicate stable event IDs because publication is at-least-once.
- Workers will claim durable work with bounded leases or database locking; no in-memory guarantee is sufficient across instances.

These are implementation intentions, not guarantees provided by the current scaffold. The financial schema and transaction protocol require tests before acceptance.

## Authentication

External identity-provider integration is deferred as permitted by the challenge. Add a ProviderIdentityPort at the application boundary. Provider identity and reference ownership still require domain validation. Health endpoints remain public; queue transport is internal and trusted.

## Decisions still required

Before financial implementation, define zero-amount semantics, reference chains and nonprocessed references, reversal uniqueness scope, idempotency scope, canonical hash normalization, status mappings, failure taxonomy, reference TTL/backoff, and operational recovery for permanently failed messages. No business endpoints are exposed until these contracts are defined.
