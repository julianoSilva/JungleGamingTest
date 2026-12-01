# MVP backlog

- [x] **MVP-01 — Domain contracts and architecture:** domain semantics, failure codes, HTTP statuses, canonical payload hashing v1, replay responses, and retry/recovery policies are fixed in docs/PROCESSING_CONTRACT.md, with pure contract helpers and unit tests.
- [x] **MVP-02 — Project and infrastructure:** scaffold Bun/NestJS, PostgreSQL, LocalStack, health endpoints, and migration tooling. Preserve the original requirements in CHALLENGE.md.
- [x] **MVP-03 — Domain model:** implement Money, wallet, transactions, ledger entries, inbox/outbox, and integration-event classes with domain tests.
- [x] **MVP-04 — Database safeguards:** add MikroORM mappings and financial migrations with database-enforced invariants. Schema and mappings verified against real PostgreSQL; concurrency acceptance remains MVP-07/MVP-12.
- [x] **MVP-05 — Wallet use cases:** implement funded wallet creation, wallet lookup, and ledger pagination. HTTP/PostgreSQL tests cover atomic opening records, zero funding, duplicate creation races, input validation, pagination, and rollback on outbox failure.
- [x] **MVP-06 — Transaction processing:** shared decisions, reference/reversal validation, and atomic fresh-operation PostgreSQL persistence are implemented and tested. External exposure still depends on MVP-07 replay/concurrency completion.
- [x] **MVP-07 — Concurrency and idempotency:** locking, hashing, saved-result replay/conflicts, and three-process PostgreSQL concurrency acceptance pass, including 50 duplicates, competing bets, independent wallets, restart, and lost response after commit. Broker-specific recovery remains MVP-09/MVP-10/MVP-12.
- [x] **MVP-08 — HTTP API:** submission and both transaction lookups use the shared processor/read port, with strict validation, exact saved replay, consistent status/error mapping, correlation headers, and real PostgreSQL HTTP tests plus HTTP/SQS identity verification.
- [x] **MVP-09 — SQS consumption:** atomic inbox, post-commit acknowledgement, retry/DLQ, visibility and crash recovery pass; three-process fleet tests and serialized receipts/bounded shutdown hardening complete Step 7.
- [x] **MVP-10 — Asynchronous workers:** durable reference continuation shares financial decisions and wallet locking; concurrent outbox publishers use expiring token-fenced leases, stable event IDs, and persistent backoff. Real PostgreSQL/LocalStack tests cover atomic rollback, competing workers, and publisher process crashes.
- [ ] **MVP-11 — Reconciliation and observability:** implement consistent reconciliation, structured processing logs, and metrics.
- [ ] **MVP-12 — Acceptance and delivery:** verify real-container integration, three-process concurrency, redelivery, crash recovery, and complete the demonstration and documentation.

Task IDs follow the original proposed implementation order and remain stable when tasks are completed. MVP-06 and MVP-07 must be delivered together before financial processing is exposed.

Completed: **MVP-01 through MVP-10 and Step 5.5**. Next is MVP-11 reconciliation and observability. Authentication stays deferred.

First vertical slice: create funded wallet → submit idempotent BET → persist ledger/outbox → reconcile balance.

## Agreed execution order

Work through these steps one at a time, completing and verifying each before starting the next. MVP-06 and MVP-07 form one delivery milestone; do not expose financial processing until both are complete.

1. [x] **Processing contract (MVP-01):** canonical business-payload hashing v1, stable failure codes, saved replay responses, HTTP status mapping, and reference/recovery policies documented and unit tested. This step adds no wager execution, persistence orchestration, endpoints, or workers.
2. [x] **Shared use case (MVP-06):** ProcessWager handles BET, WIN, LOSS, REFUND, and ROLLBACK behind one application entry point, producing transaction/wallet/ledger/event/result/retry changes through a store port. Decision tests cover business outcomes; no production store adapter or endpoints are wired yet.
3. [x] **Atomic processing and wallet locking (MVP-06/MVP-07):** PostgreSQL adapter locks the affected wallet and commits transaction result, balance, ledger, reference retry schedule, and outbox together. Real database tests cover competing operations, wallet independence, bounded SQL retries, and failure rollback through commit. Adapter remains internal.
4. [x] **Persistent idempotency (MVP-07):** identical requests replay saved outcomes/observed balances; changed payloads and new keys for existing external IDs produce precise conflicts. Tests verify unchanged events/deadlines, fresh ORM replay, rollback key reuse, and deterministic cross-wallet uniqueness races. No wagering endpoints are exposed yet.
5. [x] **PostgreSQL concurrency verification (MVP-07):** three independent Bun processes verify 50 concurrent duplicate bets produce one debit; competing 80.00 BRL bets leave 20.00 BRL; independent wallets make progress while another is blocked; conflicting payloads produce one effect; full process restart preserves historical replay; kill after commit/before response is safe. Every final wallet is audited against its ledger. SQS acknowledgement/publisher/reference-worker recovery remains later work.

**5.5. [x] SQS recovery (brought forward from MVP-09/MVP-12):** Nest consumer reuses the shared use case with atomic inbox, post-commit acknowledgement, visibility heartbeats, retries/DLQ, and drain. Real PostgreSQL/LocalStack tests verify consumer kills before/after commit, original-message redelivery, duplicate/conflicting delivery identities, unchanged ledger/outbox on replay, inbox-completion rollback, direct/queue identity sharing, temporary broker transport outage, and runtime lifecycle. Concurrent outbox publishing and pending-reference continuation stay in Step 8.

6. [x] **Wagering HTTP endpoints (MVP-08):** POST submission and both GET lookups are wired into AppModule, sharing processing/replay with SQS. PostgreSQL HTTP tests cover all operation kinds, historical balances, statuses, header/input validation, conflicts, concurrency, infrastructure errors, and opening audit; LocalStack tests verify cross-transport identity.
7. [x] **SQS consumption hardening (MVP-09):** three continuous consumer processes verify duplicate/competing deliveries; serialized receipt controls suppress stale actions after release; bounded/idempotent shutdown handles hung handlers/open SQL transactions; tests cover heartbeat/ACK/release races and uncertain ACK/DLQ confirmations. Compose worker stop grace is 40 seconds. Baseline consumer recovery remains covered by Step 5.5.
8. [x] **Recovery workers (MVP-10):** durable reference retries preserve identity/deadline and complete under wallet locks; leased concurrent outbox publishers recover after failures and process death, preserving event IDs. Both run alongside SQS intake with bounded shutdown. PostgreSQL/LocalStack verification covers replay after resolution, competing workers, busy wallets, expiry, atomic failure rollback, broker backoff, stale lease fencing, and publisher kills before/after send.

Then finish MVP-11 observability/reconciliation and MVP-12 acceptance/delivery. Authentication remains deferred. Next: **MVP-11 — Reconciliation and observability**.
