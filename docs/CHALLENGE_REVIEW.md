# Challenge recheck — 2026-12-02

Source: [CHALLENGE.md](../CHALLENGE.md), including the mandatory restrictions, eight concurrency/recovery cases and evaluation table. Reviewed against the working tree on `948dda5`, including the uncommitted authenticated-container test changes. This is a requirement/code/evidence review, not a new execution of the suites or a claim of production certification.

**Conclusion:** no additional mandatory functional feature was identified as missing. Required financial, concurrency, persistence, transport and observability behavior has implementation and recent executable evidence. Delivery documentation has now been reconciled with the implemented authentication/container setup as the follow-up to this review. Full-scale capacity findings remain open and must not be represented as passing.

## Requirement coverage

| Challenge points | Current implementation/evidence | Assessment |
| --- | --- | --- |
| §4 stack and reproducibility | Bun 1.4.5, strict TypeScript, NestJS, PostgreSQL, LocalStack, MikroORM, pinned Compose images, frozen lockfile and reversible migrations | Covered locally |
| §5, §6.1 exact money | Decimal strings and decimal.js in the financial domain; NUMERIC(20,2) storage; no financial use of Number/parseFloat/toNumber found in inspected src paths. Number conversions inspected concern ports, counters, limits, durations and receive counts | Covered; BRL request restriction is explicitly allowed |
| §6 domain/schema safeguards | Private factories/rehydration, defensive Date copies, immutable ledger, unique wallet/provider/key/inbox identities, reference ownership, nonnegative bounded balances, deferred balance/ledger guards | Covered by domain/schema/atomicity tests |
| §7 financial rules | BET/WIN/LOSS/REFUND/ROLLBACK, exact full reversals, distinct insufficient-reversal-funds code, terminal immutability, historical replay and durable reference backoff/24-hour TTL | Covered |
| §8 concurrency | Wallet row locks with bounded SQL retries, independent wallet progress, three API/three worker instances | Covered by component and actual container runtime evidence |
| §9 HTTP | Opening, wallet/ledger reads, both transaction lookups, mandatory key/canonical hash/conflicts, status distinctions, reconciliation and separate public liveness/readiness | Covered; provider-scoped generic 403 behavior is documented |
| §10 SQS | Shared use case, durable inbox, commit-before-ACK, visibility/retry/DLQ, safe redelivery and graceful stop | Covered with real LocalStack and process/container failure cases |
| §11 outbox/events | Atomic financial/outbox commit, concurrent leased/fenced publication, stable IDs, concrete versioned event subclasses, required four events and durable downstream deduplication demonstration | Covered; delivery is at least once, not exactly once |
| §12 observability | Safe JSON correlation/identity logging, counters/gauges/latencies/lag, discrepancy signals, API monitor authorization and private worker metrics | Covered |
| §13 required scenarios | All eight are exercised: 50 duplicates, competing bets, independent wallets, ≥3 instances, post-commit/pre-ACK death, concurrent publishers, missing reference, restart/ledger consistency | Covered by the 11-case real-Keycloak container runtime and component suites |
| §2 authentication | Actual Keycloak IdP, JWT/JWKS validation, caller permissions/provider-wallet access, replay authorization, real-token expiry/rotation/outage/restart tests; health public, SQS internally trusted | Implemented beyond the minimum; authentication is optional and scores no points |
| §14 delivery documentation | Architecture/runbook/test index now describe implemented guards, grants, authenticated commands and container tests; original MVP records are explicitly historical | Updated in the delivery follow-up |

The earlier 37-row [acceptance checklist](ACCEPTANCE_CHECKLIST.md) remains a useful detailed financial/test crosswalk, but its 398-test/deferred-auth baseline is historical. Its statement that AUTH-01 is next is not current status.

## Recent evidence checked

The [authenticated container report](evidence/2026-12-02/container-auth-tests.json) records:

- 503 tests in 34 files inside the Linux test container, with TypeScript passing.
- 11 production-entry-point, multi-instance runtime scenarios using real Keycloak.
- 20 focused real-Keycloak HTTP checks.
- 32 quick stress cases at operations=100/concurrency=4.
- ST-37/38/39 authentication prechecks and an eight-second ST-36 load at concurrency 2.
- Healthy persistent development API/worker startup, preserved infrastructure container IDs and safe real-token smoke checks.

All 20 source-file fingerprints in that report still matched the working tree during this recheck. The report's component/runtime/identity stages were marked passed. These are recorded runs; they were not rerun just to assemble this audit. The [AUTH-08 demo evidence](evidence/2026-12-02/auth08-local-demonstration.json) additionally records fresh-volume/default/uncached builds, actual setup/token/grant CLIs, identity recreation, pending work and final ledger/event reconciliation.

## Delivery follow-up status

1. **Documentation — completed.** ARCHITECTURE.md now describes the six application tables, Keycloak's separate database, global guards, current grants, stored-resource replay authorization and container/test entry points. OPERATIONS.md uses monitor/manager tokens, current startup/test commands and the actual migration 0004 rollback effect. tests/README.md points to automatic isolated tests. Original MVP checklist/sign-off records are explicitly historical, with current evidence links; their earlier pass results were not rewritten.
2. **Commit packaging — included in this delivery changeset.** The authenticated container/test rework, audit and documentation updates are packaged together as requested. Source fingerprints and previously recorded successful test runs remain available in the evidence catalog.
3. **Performance — open for the next pass.** Full-scale ST-06 intermittent 503s and ST-36 publication-drain failure remain unresolved. Migration 0003 improved the query plan, but its full-scale retest still had 149802 unpublished events at the drain deadline. Bounded authenticated passes do not resolve that capacity result or establish the intermittent 503 root cause. See [outbox findings](OUTBOX_OPTIMIZATION.md) and [503 investigation](503_INVESTIGATION.md). The challenge imposes no target RPS and treats load testing as optional.
4. **Policy/persistence interpretation — agreed and implemented locally.** FAILED stays reserved for explicitly proven permanent accepted failures; unknown/transient/uncertain storage errors do not create a terminal record. The user approved controlled broker recovery: retained published outbox envelopes replay with original IDs, pending rows continue through the normal publisher, and consumer deduplication survives broker replacement. See [the procedure and verification](BROKER_RECOVERY.md). This adds outbound reconstruction, not full broker persistence; lost unaccepted intake and unarchived DLQ remain outside its scope. Live AWS IAM verification stays deferred.

## Interpretations and limits to explain

- FAILED exists in the domain/schema/read/replay contract, but there is no automatic production recorder for every infrastructure error. The current policy never invents FAILED from transient exhaustion or uncertain commit; permanent invalid deliveries go to DLQ. Retain that distinction in the presentation. If an automatic proven-permanent FAILED path is expected by the reviewer, agree its classification/recording contract first; the challenge does not prescribe such a recorder.
- LocalStack message state is ephemeral on broker replacement. Controlled recovery from the retained published outbox is now exercised against actual disposable broker replacement. It preserves event identities and downstream deduplication without modifying financial state. It does not prove broker message durability or recover lost unaccepted intake/DLQ; retain those limits in the presentation.
- AWS IAM enforcement remains explicitly deferred by the user. The challenge treats SQS as trusted internal transport; live cloud IAM verification is not a mandatory missing challenge feature.
- OpenTelemetry, dashboards and double-entry bookkeeping are optional. No frontend is specified by the challenge. These do not need to be added merely to close the mandatory checklist.
- Tests and inspection support the current conclusion; they do not prove correctness under every possible load or failure. Do not infer a numeric evaluation score or production readiness from the green local suites.
