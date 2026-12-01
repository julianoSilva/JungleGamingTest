# MVP backlog

- [x] **MVP-01 — Domain contracts and architecture:** domain semantics, failure codes, HTTP statuses, canonical payload hashing v1, replay responses, and retry/recovery policies are fixed in docs/PROCESSING_CONTRACT.md, with pure contract helpers and unit tests.
- [x] **MVP-02 — Project and infrastructure:** scaffold Bun/NestJS, PostgreSQL, LocalStack, health endpoints, and migration tooling. Preserve the original requirements in CHALLENGE.md.
- [x] **MVP-03 — Domain model:** implement Money, wallet, transactions, ledger entries, inbox/outbox, and integration-event classes with domain tests.
- [x] **MVP-04 — Database safeguards:** add MikroORM mappings and financial migrations with database-enforced invariants. Schema and mappings verified against real PostgreSQL; concurrency acceptance remains MVP-07/MVP-12.
- [x] **MVP-05 — Wallet use cases:** implement funded wallet creation, wallet lookup, and ledger pagination. HTTP/PostgreSQL tests cover atomic opening records, zero funding, duplicate creation races, input validation, pagination, and rollback on outbox failure.
- [x] **MVP-06 — Transaction processing:** shared decisions, reference/reversal validation, and atomic fresh-operation PostgreSQL persistence are implemented and tested. External exposure still depends on MVP-07 replay/concurrency completion.
- [x] **MVP-07 — Concurrency and idempotency:** locking, hashing, saved-result replay/conflicts, and three-process PostgreSQL concurrency acceptance pass, including 50 duplicates, competing bets, independent wallets, restart, and lost response after commit. Broker-specific recovery remains MVP-09/MVP-10/MVP-12.
- [ ] **MVP-08 — HTTP API:** expose transaction submission and both lookup endpoints with validation and consistent status mappings.
- [ ] **MVP-09 — SQS consumption:** implement atomic inbox, retries, DLQ, and graceful shutdown.
- [ ] **MVP-10 — Asynchronous workers:** implement reference retries and concurrent transactional-outbox publication.
- [ ] **MVP-11 — Reconciliation and observability:** implement consistent reconciliation, structured processing logs, and metrics.
- [ ] **MVP-12 — Acceptance and delivery:** verify real-container integration, three-process concurrency, redelivery, crash recovery, and complete the demonstration and documentation.

Task IDs follow the original proposed implementation order and remain stable when tasks are completed. MVP-06 and MVP-07 must be delivered together before financial processing is exposed.

Completed: **MVP-01 through MVP-07**. Step 5.5 brings SQS recovery forward before wagering HTTP exposure. Follow the steps below one at a time. Authentication stays deferred.

First vertical slice: create funded wallet → submit idempotent BET → persist ledger/outbox → reconcile balance.

## Agreed execution order

Work through these steps one at a time, completing and verifying each before starting the next. MVP-06 and MVP-07 form one delivery milestone; do not expose financial processing until both are complete.

1. [x] **Processing contract (MVP-01):** canonical business-payload hashing v1, stable failure codes, saved replay responses, HTTP status mapping, and reference/recovery policies documented and unit tested. This step adds no wager execution, persistence orchestration, endpoints, or workers.
2. [x] **Shared use case (MVP-06):** ProcessWager handles BET, WIN, LOSS, REFUND, and ROLLBACK behind one application entry point, producing transaction/wallet/ledger/event/result/retry changes through a store port. Decision tests cover business outcomes; no production store adapter or endpoints are wired yet.
3. [x] **Atomic processing and wallet locking (MVP-06/MVP-07):** PostgreSQL adapter locks the affected wallet and commits transaction result, balance, ledger, reference retry schedule, and outbox together. Real database tests cover competing operations, wallet independence, bounded SQL retries, and failure rollback through commit. Adapter remains internal.
4. [x] **Persistent idempotency (MVP-07):** identical requests replay saved outcomes/observed balances; changed payloads and new keys for existing external IDs produce precise conflicts. Tests verify unchanged events/deadlines, fresh ORM replay, rollback key reuse, and deterministic cross-wallet uniqueness races. No wagering endpoints are exposed yet.
5. [x] **PostgreSQL concurrency verification (MVP-07):** three independent Bun processes verify 50 concurrent duplicate bets produce one debit; competing 80.00 BRL bets leave 20.00 BRL; independent wallets make progress while another is blocked; conflicting payloads produce one effect; full process restart preserves historical replay; kill after commit/before response is safe. Every final wallet is audited against its ledger. SQS acknowledgement/publisher/reference-worker recovery remains later work.

**5.5. [ ] SQS recovery (brought forward from MVP-09/MVP-12):** implement the consumer prerequisites (shared use case, atomic persistent inbox, post-commit acknowledgement, transient retries/DLQ, and shutdown handling), then verify real LocalStack redelivery after killing a consumer between commit and acknowledgement. Prove rollback before commit, duplicate/conflicting messages, restart, and unchanged ledger/outbox effects. Concurrent outbox publishing and pending-reference workers stay in Step 8.

6. [ ] **Wagering HTTP endpoints (MVP-08):** expose submission and both transaction lookups only after the processing milestone passes.
7. [ ] **SQS consumption (MVP-09):** reuse the shared use case with persistent inbox deduplication, retries, DLQ, and graceful shutdown.
8. [ ] **Recovery workers (MVP-10):** implement durable reference retries and concurrent outbox publication/recovery.

Then finish MVP-11 observability/reconciliation and MVP-12 acceptance/delivery. Authentication remains deferred. Next: **5.5 — SQS recovery**; Step 6 remains unstarted. Step 7 will complete any remaining consumer hardening identified during 5.5.
