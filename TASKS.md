# MVP backlog

- [x] **MVP-01 — Domain contracts and architecture:** domain semantics, failure codes, HTTP statuses, canonical payload hashing v1, replay responses, and retry/recovery policies are fixed in docs/PROCESSING_CONTRACT.md, with pure contract helpers and unit tests.
- [x] **MVP-02 — Project and infrastructure:** scaffold Bun/NestJS, PostgreSQL, LocalStack, health endpoints, and migration tooling. Preserve the original requirements in CHALLENGE.md.
- [x] **MVP-03 — Domain model:** implement Money, wallet, transactions, ledger entries, inbox/outbox, and integration-event classes with domain tests.
- [x] **MVP-04 — Database safeguards:** add MikroORM mappings and financial migrations with database-enforced invariants. Schema and mappings verified against real PostgreSQL; concurrency acceptance remains MVP-07/MVP-12.
- [x] **MVP-05 — Wallet use cases:** implement funded wallet creation, wallet lookup, and ledger pagination. HTTP/PostgreSQL tests cover atomic opening records, zero funding, duplicate creation races, input validation, pagination, and rollback on outbox failure.
- [x] **MVP-06 — Transaction processing:** shared decisions, reference/reversal validation, and atomic fresh-operation PostgreSQL persistence are implemented and tested. External exposure still depends on MVP-07 replay/concurrency completion.
- [ ] **MVP-07 — Concurrency and idempotency:** wallet locking, hashing, persistent saved results, and replay/conflict resolution are implemented; full concurrency acceptance remains Step 5.
- [ ] **MVP-08 — HTTP API:** expose transaction submission and both lookup endpoints with validation and consistent status mappings.
- [ ] **MVP-09 — SQS consumption:** implement atomic inbox, retries, DLQ, and graceful shutdown.
- [ ] **MVP-10 — Asynchronous workers:** implement reference retries and concurrent transactional-outbox publication.
- [ ] **MVP-11 — Reconciliation and observability:** implement consistent reconciliation, structured processing logs, and metrics.
- [ ] **MVP-12 — Acceptance and delivery:** verify real-container integration, three-process concurrency, redelivery, crash recovery, and complete the demonstration and documentation.

Task IDs follow the original proposed implementation order and remain stable when tasks are completed. MVP-06 and MVP-07 must be delivered together before financial processing is exposed.

Completed: **MVP-01 through MVP-06**. MVP-07 implementation is ready for the Step 5 concurrency acceptance suite. Follow the steps below one at a time. Authentication stays deferred.

First vertical slice: create funded wallet → submit idempotent BET → persist ledger/outbox → reconcile balance.

## Agreed execution order

Work through these steps one at a time, completing and verifying each before starting the next. MVP-06 and MVP-07 form one delivery milestone; do not expose financial processing until both are complete.

1. [x] **Processing contract (MVP-01):** canonical business-payload hashing v1, stable failure codes, saved replay responses, HTTP status mapping, and reference/recovery policies documented and unit tested. This step adds no wager execution, persistence orchestration, endpoints, or workers.
2. [x] **Shared use case (MVP-06):** ProcessWager handles BET, WIN, LOSS, REFUND, and ROLLBACK behind one application entry point, producing transaction/wallet/ledger/event/result/retry changes through a store port. Decision tests cover business outcomes; no production store adapter or endpoints are wired yet.
3. [x] **Atomic processing and wallet locking (MVP-06/MVP-07):** PostgreSQL adapter locks the affected wallet and commits transaction result, balance, ledger, reference retry schedule, and outbox together. Real database tests cover competing operations, wallet independence, bounded SQL retries, and failure rollback through commit. Adapter remains internal.
4. [x] **Persistent idempotency (MVP-07):** identical requests replay saved outcomes/observed balances; changed payloads and new keys for existing external IDs produce precise conflicts. Tests verify unchanged events/deadlines, fresh ORM replay, rollback key reuse, and deterministic cross-wallet uniqueness races. No wagering endpoints are exposed yet.
5. [ ] **PostgreSQL concurrency verification (MVP-07):** prove 50 concurrent duplicate bets produce one debit; two 80.00 BRL bets against 100.00 BRL produce one success, one rejection, and 20.00 BRL remaining; replay preserves the original balance after later operations; reconcile every final wallet against its ledger.
6. [ ] **Wagering HTTP endpoints (MVP-08):** expose submission and both transaction lookups only after the processing milestone passes.
7. [ ] **SQS consumption (MVP-09):** reuse the shared use case with persistent inbox deduplication, retries, DLQ, and graceful shutdown.
8. [ ] **Recovery workers (MVP-10):** implement durable reference retries and concurrent outbox publication/recovery.

Then finish MVP-11 observability/reconciliation and MVP-12 acceptance/delivery. Authentication remains deferred. The next step is **5 — PostgreSQL concurrency verification**; it has not started. Step 5 must pass before exposing the use case externally.
