# MVP backlog

- [x] Scaffold Bun/NestJS project, local infrastructure, health endpoints, and migration tooling.
- [x] Preserve original requirements in CHALLENGE.md.
- [ ] Finalize domain semantics, failure codes, API statuses, and canonical payload hashing.
- [ ] Implement Money, wallet, transactions, ledger entries, and integration-event classes with domain tests.
- [ ] Add MikroORM mappings and financial migrations with database-enforced invariants.
- [ ] Implement funded wallet creation, wallet lookup, and ledger pagination.
- [ ] Implement shared wager processing with wallet locking and persistent idempotency.
- [ ] Expose transaction submission and both lookup endpoints.
- [ ] Implement atomic inbox and SQS consumption with retries, DLQ, and graceful shutdown.
- [ ] Implement reference retry worker and concurrent transactional-outbox publication.
- [ ] Implement consistent reconciliation, structured processing logs, and metrics.
- [ ] Verify real-container integration, three-process concurrency, redelivery, and crash recovery.
- [ ] Complete reproducible demonstration and documentation.

First vertical slice: create funded wallet → submit idempotent BET → persist ledger/outbox → reconcile balance.
