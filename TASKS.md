# MVP backlog

- [ ] **MVP-01 — Domain contracts and architecture:** finalize domain semantics, failure codes, HTTP statuses, canonical payload hashing, and retry policies.
- [x] **MVP-02 — Project and infrastructure:** scaffold Bun/NestJS, PostgreSQL, LocalStack, health endpoints, and migration tooling. Preserve the original requirements in CHALLENGE.md.
- [x] **MVP-03 — Domain model:** implement Money, wallet, transactions, ledger entries, inbox/outbox, and integration-event classes with domain tests.
- [x] **MVP-04 — Database safeguards:** add MikroORM mappings and financial migrations with database-enforced invariants. Schema and mappings verified against real PostgreSQL; concurrency acceptance remains MVP-07/MVP-12.
- [ ] **MVP-05 — Wallet use cases:** implement funded wallet creation, wallet lookup, and ledger pagination.
- [ ] **MVP-06 — Transaction processing:** implement shared wager processing and reference/reversal validation with atomic financial persistence.
- [ ] **MVP-07 — Concurrency and idempotency:** implement wallet locking, canonical payload hashing, persistent original results, and concurrent replay/conflict handling.
- [ ] **MVP-08 — HTTP API:** expose transaction submission and both lookup endpoints with validation and consistent status mappings.
- [ ] **MVP-09 — SQS consumption:** implement atomic inbox, retries, DLQ, and graceful shutdown.
- [ ] **MVP-10 — Asynchronous workers:** implement reference retries and concurrent transactional-outbox publication.
- [ ] **MVP-11 — Reconciliation and observability:** implement consistent reconciliation, structured processing logs, and metrics.
- [ ] **MVP-12 — Acceptance and delivery:** verify real-container integration, three-process concurrency, redelivery, crash recovery, and complete the demonstration and documentation.

Task IDs follow the original proposed implementation order and remain stable when tasks are completed. MVP-06 and MVP-07 must be delivered together before financial processing is exposed.

Completed foundation: **MVP-02, MVP-03, MVP-04**. **MVP-01** remains open for hashing, HTTP mapping, and reference retry policy. Next implementation: **MVP-05**, followed by the shared processing use case and concurrency/idempotency work. Authentication stays deferred.

First vertical slice: create funded wallet → submit idempotent BET → persist ledger/outbox → reconcile balance.
