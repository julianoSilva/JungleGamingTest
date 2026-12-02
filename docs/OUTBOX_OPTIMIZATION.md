# Outbox claim optimization — 2026-12-02

Migration `0003_outbox_claim_order` replaces the unpublished-event index `(next_attempt_at, occurred_at, id)` with `(occurred_at, id) WHERE published_at IS NULL`. This matches the publisher's oldest-first `LIMIT 1` ordering, allowing it to stop after finding an eligible unlocked event instead of sorting the entire pending backlog.

The SQL claim is unchanged and extracted into `CLAIM_OUTBOX_SQL` so the query-plan test exercises the publisher's actual statement. Retry eligibility, lease expiry, `FOR UPDATE SKIP LOCKED`, atomic lease acquisition and fencing remain unchanged. No publication batching, worker scaling, pool changes or increased test deadlines are included.

## Verification

- On a disposable 100000-event due backlog, EXPLAIN ANALYZE of the actual UPDATE changed from a sequential scan plus disk sort to an ordered index scan. One measured execution was 39.328 ms before and 0.229 ms after; this is local evidence, not a hardware-independent performance threshold. [Full plans](evidence/2026-12-02/outbox-optimized-plan.json).
- The plan test also rolls the migration down/up and rolls claim writes back. Existing lease, skip-locked, retry, fencing and broker-failure tests passed.
- `bun run test:system`: strict TypeScript and 418 tests across 27 files passed, zero failures, 115.03 seconds. Test fixtures now discover and apply all numbered up migrations instead of a fixed two-file list.
- Full-default ST-36 was run separately after regression checks, using its existing 600-second traffic and 300-second outbox-drain settings. Its result and workload limitations are recorded with the stress evidence.

## Full-default ST-36 result

**Still failed:** project `wager-stress-e9d71d282d7b` timed out waiting for outbox drain, with **149802 events unpublished**. The post-traffic outbox contained 295890 events. Publication continued during recovery, but could not catch up within the original deadline. The live plan used `outbox_claim_order`; the global scan/sort defect is removed, but it was not the only throughput limit.

The workload recorded 214686 HTTP calls with zero 5xx/transport failures, 32974 confirmed input sends, and 678 successful metric scrapes. A post-traffic read-only snapshot found zero wallet/ledger discrepancies across 165920 transactions. Final stress audits/event-consumer checks were not completed because publication drain failed; this is not a stress acceptance pass. The isolated containers/volume were removed, and the development services remained running.

[Curated evidence](evidence/2026-12-02/outbox-optimized-st36.json) includes the original report hash, all scenario results, measurements, backlog samples, financial snapshot, representative telemetry and live plan. The full raw report/log remain locally in `.stress/`. This was a fresh standalone ST-36 stack; the historical failed run followed ST-07–35, so the lower pending count is not a controlled throughput comparison. The plan fixture provides the direct before/after evidence for the query improvement.

Next work should measure the remaining publication path—database round trips, broker-send latency and worker concurrency—before choosing a throughput change. Retain the existing fault/replay/fencing checks and drain deadline.

## Limits and rollout

The index removes the global sort; future-scheduled events and active leases still require filtering while scanning in occurrence order. Large runs of ineligible oldest events can therefore cost more than the all-due plan fixture. This change does not establish unlimited publisher or broker capacity.

Apply with `bun run db:migrate`. The existing migration runner uses transactional DDL; building the replacement index holds a write-blocking table lock, so an existing large/live deployment needs a maintenance window or a separately designed concurrent-index rollout. The original migration is retained, and the new down migration restores its index. Disposable test stacks apply the new migration automatically; the development database is not migrated by these tests.

Development rollout on 2026-12-02: ran `bun run db:migrate` against the configured local `wagering` database. Migration `0003_outbox_claim_order.up.sql` was applied successfully. PostgreSQL catalogs confirmed the replacement `outbox_claim_order` index is valid and the previous `outbox_due` index is absent.
