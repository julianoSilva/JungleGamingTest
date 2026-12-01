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

Models, schema/mappings, wallet/wagering HTTP, both lookups, and atomic processing/replay are tested. Three-process financial/SQS fleet acceptance, crash/redelivery recovery, and bounded shutdown/receipt race tests pass. Reference/outbox workers, reconciliation/metrics, and publisher recovery remain future work.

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

DomainError exposes stable financial/state codes; ApplicationError exposes request/resource/storage codes. The complete taxonomy and HTTP mappings are fixed in [the processing contract](docs/PROCESSING_CONTRACT.md). Invalid input is not automatically persisted as a business rejection, invalid terminal transitions are programming errors, and transient failures never become FAILED merely because a retry budget expired.

## Wallet application boundary

The plain WalletService depends on a narrow WalletStore port; the PostgreSQL adapter owns the MikroORM transaction. Nest modules construct these classes explicitly, and PersistenceModule owns connection shutdown. Authentication stays deferred with no user/password tables.

Funded creation commits the wallet at version 1, processed internal OPENING, credit ledger, and WagerTransactionProcessed/WalletBalanceChanged outbox events together. Zero funding creates only a wallet. Internal opening IDs use the reserved `__internal__` provider and `internal:opening:<walletId>` idempotency namespace; the future provider input boundary must reject that provider namespace. Publication is still deferred to the outbox worker.

The database unique constraint resolves creation races into one success and 409 conflicts. No application read-before-insert check is used. Tests inject an outbox insertion failure to prove the entire opening rolls back, and a transient SQL failure to verify 503 classification. Unexpected failures return 500; logs expose only error codes, never SQL parameters.

The wallet endpoints validate UUIDs, decimal-string money, supported currency (BRL), unexpected fields, cursor shape, and bounded page size. Existing wallet reads return 200, creation 201, invalid input/cursor 400, missing wallet 404, duplicate wallet 409, temporary storage failure 503, and unexpected storage failure 500. Application errors remain independent of HTTP and carry stable machine-readable codes.

Ledger pagination uses an opaque versioned base64url cursor containing wallet/entry IDs. It is validated and scoped to the requested wallet, not an authorization token. Entries are ordered by `(created_at, id)`. The adapter resolves the cursor timestamp through a database subquery to preserve PostgreSQL microseconds; converting it to JavaScript Date would skip or repeat entries. Ledger immutability keeps existing cursor anchors stable. New entries are visible between pages; no frozen read snapshot is promised across requests.

## Authentication

External identity-provider integration is deferred as permitted by the challenge. Add a ProviderIdentityPort at the application boundary. Provider identity and reference ownership still require domain validation. Health endpoints remain public; queue transport is internal and trusted.

## Processing contract

[docs/PROCESSING_CONTRACT.md](docs/PROCESSING_CONTRACT.md) fixes hashing, identity/replay, statuses, references, TTL, and retries. The core milestone is accepted and exposed through HTTP/SQS. API details are in [HTTP_API.md](docs/HTTP_API.md), and consumer recovery is in [SQS_RECOVERY.md](docs/SQS_RECOVERY.md). Reference/outbox workers remain later work.

## Shared wager use case

`ProcessWager` is independent of NestJS, ORM, and broker APIs. It normalizes input and supplies a decision callback to WagerProcessingStore. Optional InboxDelivery metadata carries consumer/message identity/hash without SDK types in application/domain code. PostgreSQL claims inbox first when present, resolves transaction identity, locks the wallet, and saves the full bundle. IDs use an injected function and database time. Both Nest HTTP and SQS modules wire this same processor/adapter.

The callback copies the loaded wallet before applying a movement. Expected financial/reference violations produce REJECTED plus a rejection event; missing/nonterminal references produce PENDING_REFERENCE plus an initial retry schedule/event. Successful operations produce a processed event, adding a ledger entry and balance-changed event only when money moves. References are validated before movement, duplicate reversal checks apply only to REFUND/ROLLBACK, and credit capacity overflow has a distinct BALANCE_LIMIT_EXCEEDED code. No failure is silently converted into a business rejection: unexpected state/store errors propagate for the future transaction adapter to roll back and classify.

Unit decision tests supplement real PostgreSQL integration and three-process acceptance tests. They cover exact movements, all kinds/directions, no movement for LOSS/rejections/waiting references, identity checks, reference precedence, retry plans, events, and unchanged source aggregates after exceptions. Database suites cover transaction atomicity, retries, lock scope, replay/conflicts, simultaneous requests, restart, and lost response after commit.

## Atomic PostgreSQL wager adapter

Each attempt uses a fresh forked EntityManager and READ COMMITTED SQL transaction. It sets a two-second lock timeout and ten-second statement timeout, locks only the requested wallet with SELECT FOR UPDATE, and then reads references/reversal records. Same-wallet writers serialize; immutable processed references and matching reversals are checked while holding that wallet lock. Mismatched references on other wallets are read for validation without acquiring another wallet lock, avoiding cross-wallet lock cycles.

Database time is sampled after acquiring the wallet lock so a waiting operation does not use transaction-start time as its processing timestamp. Raw timestamptz output is explicitly parsed into Date. The store flushes the wager outcome/result first, then the managed wallet change, ledger entry, and pending outbox events. Pending-reference outcomes persist attempts, nextAttemptAt, and the absolute expiresAt together. Deferred financial constraints are evaluated before transactional() resolves, so neither a result nor an integration event escapes before a successful commit.

Deadlock, serialization, and lock-timeout errors restart the complete SQL transaction with a fresh identity map, at most three attempts and 25–100 ms jittered waits. Other connectivity/statement-timeout errors are transient without blind retry after an uncertain commit. Exhaustion returns STORAGE_UNAVAILABLE and creates no artificial FAILED record. Shared safe error classification logs codes and identifiers without ORM messages/SQL parameters.

Existing key/provider-external identities are resolved before the wallet lock, so a retry does not depend on current wallet balance or a referenced operation becoming available. Fresh requests resolve again after acquiring the lock to see a same-wallet winner that committed while they waited. One query retrieves both identity matches using the same statement snapshot, giving the key deterministic precedence. Matching key/hash returns a detached saved result with only idempotentReplay changed; a changed hash raises IDEMPOTENCY_CONFLICT, while an existing provider/external identity under another key raises EXTERNAL_TRANSACTION_CONFLICT.

A unique-constraint collision across different wallets is handled only after transactional() has rolled back the losing work. A fresh transaction reads the committed winner and applies the same replay/conflict rules; it never queries the aborted transaction context or runs business decisions again. If resolution cannot find a winner, return a transient error. Existing snapshots are checked for matching transaction/status/failure metadata and valid exact money. Missing/inconsistent results return STORAGE_FAILURE, never a recomputed balance. No in-memory deduplication cache or global lock is used. Replaying PENDING_REFERENCE leaves its schedule and events unchanged; worker continuation remains separate.

The SQS worker invokes the adapter with inbox delivery metadata; the HTTP controller invokes it without delivery metadata. Pending-reference continuation remains its scheduled worker step.

Integration tests verify every operation kind, competing bets/refunds through two independent connection pools, another wallet proceeding during an observed row-lock wait, bounded waits, and forced failures at transaction insertion, wallet update, ledger insertion, outbox insertion, and deferred commit. Nontransactional test sequences prove failure hooks were reached and retries occurred exactly three times. Test databases are disposable; the development database is not reset.

## Multi-process acceptance

The Step 5 suite spawns three independent Bun processes with separate MikroORM instances and PostgreSQL connections. It verifies unique OS/backend PIDs and uses IPC prepare/release barriers, Promise.all submissions, and observed database row-lock waits. Fifty copies of a bet produce one original result and 49 replays; competing 80.00 BRL bets against 100.00 BRL produce one debit and 20.00 BRL remaining. Separate-wallet workloads verify exact final balances/versions, and a blocked-wallet scenario proves other processes make progress without releasing its lock. Conflicting payload races produce one effect and precise conflicts.

All three processes are stopped/restarted before replaying a historical result after later wallet activity. Another case kills a child at a test-only checkpoint after committed processing but before returning the outcome, then replaces it and replays safely. This verifies lost-client-response recovery; Step 5.5 separately verifies real SQS commit-before-ack redelivery. Every scenario audits all wallets against their ledgers and checks ledger cardinality against transaction state. Child processes and randomly named test databases are cleaned up; production data is untouched. A single connection per test process gives observable backend ownership, not a throughput benchmark.

## SQS recovery brought forward as Step 5.5

SQS envelope parsing extracts the explicit key and invokes the shared request normalizer. Its independent inbox hash covers canonical `{type,data}` including that key, excluding transport timestamp/correlation fields. The SQL adapter claims/locks `(consumerName,messageId)` first, rejects changed inbox payloads, resolves transaction identity, and completes inbox processedAt in the same commit as financial records/outbox. Processed duplicates retain the original inbox timestamp and transaction result. A uniqueness-race rollback also rolls back the inbox claim; fresh winner resolution then reclaims/completes it atomically. Different transport messages for one operation converge on the same financial result.

The consumer receives one message at a time, maintains visibility while processing, and deletes only after commit. Durable business outcomes and scheduled references are acknowledged. Permanent input/identity conflicts are transferred to DLQ before source deletion. Other failures roll back, use visibility backoff, and reach DLQ at five receives without fabricated FAILED records. Failed DLQ transfer/deletion leaves redelivery safe. The broker redrive policy is a second bounded-retry defense, not a financial consistency guarantee.

The Nest worker owns polling, ORM, and SDK lifetime. It stops intake, drains work for 25 seconds, and bounds receipt-release/database cleanup separately at five seconds each. It never awaits a stuck handler again after expiry. Shutdown is idempotent; Compose stop grace is 40 seconds. Detailed policies and commands live in SQS_RECOVERY.md. JSON logs include available identities/statuses without money or payloads. Events stay in outbox until the publisher exists.

Recovery tests use real PostgreSQL/LocalStack with isolated resources. They cover duplicates/conflicts, cross-transport identity, pending-reference acceptance, inbox-completion rollback, retry/DLQ, heartbeats/drain, and actual Nest lifecycle. Consumers are killed before commit at a database checkpoint and after commit before acknowledgement; real redelivery must apply once or replay without new effects. A local proxy exercises temporary broker outage. Three continuous subprocesses also process duplicate/competing workloads while their actual database contention is observed. Publisher/reference continuation remains later work.

## SQS receipt and shutdown hardening

SqsReceipt serializes heartbeat, retry visibility, acknowledgement, and release per delivery. Release synchronously marks the handler abandoned before awaiting anything, preventing a late completion/failure from deleting, delaying, or dead-lettering a message another consumer can own. Pending heartbeat confirmation is drained before release-to-zero; already confirmed deletion suppresses later visibility operations. Only one poll may be active per consumer instance. Different instances/processes provide fleet parallelism.

Acknowledgement uncertainty after committed processing is handled separately from processing errors. It schedules safe replay when possible but does not explicitly manufacture a DLQ copy of a committed outcome; broker redrive remains the last-resort bound. DLQ transfer must confirm before source deletion. Tests inject lost confirmations both before and after real broker acceptance, proving safe original-message recovery and stable broker-ID DLQ deduplication.

The old drain timer could still await an unresolved handler indefinitely after closing resources. The runtime now races drain/release/close against explicit deadlines and shares one shutdown promise. Late task rejections are observed. Tests use actual Nest application close in separate Windows Bun subprocesses, with short test deadlines, for a deliberately never-resolving post-commit handler and an open blocked SQL transaction. Both workers exit within the test deadline and another consumer safely replays/applies the receipt. Graceful drain renews visibility and does not take the next FIFO-group message. Linux deployment uses the enabled Nest signal hooks; the Windows harness drives the same lifecycle over IPC.

## Wagering HTTP boundary

WagerModule registers ProcessWager and a narrow WagerTransactionReader port with explicit factories sharing PersistenceModule's ORM. Submission validates exactly one Idempotency-Key, rejects duplicate correlation headers, and returns the processor's committed result with status chosen from the fixed contract. The optional validated correlation header is propagated to events and echoed; otherwise a UUID is generated. There is no second financial implementation in the controller and no automatic key derivation.

The PostgreSQL reader maps either internal UUID or provider/external ID to a TransactionView, reusing the same saved-result validation as replay. Lookups return 200 for every existing status and historical balance; they never substitute current wallet balance. OPENING is supported for audit reads but excluded from submission. Internal hashes/keys and transport replay flags are omitted. The domain remains decorator-free, and the reader port is independent of Nest/ORM.

HttpModule provides one error filter and one status map for wallet/wagering routes. Known application/domain errors carry stable codes; parser errors and unexpected exceptions are sanitized without SQL or body fragments. Readiness preserves its dependency-check response. Common HTTP UUID/identifier parameter validation is shared, while the application normalizer remains transport independent. Tests cover the actual AppModule, raw duplicate headers, encoded IDs, concurrency, all outcome statuses, and cross-transport identity through real SQS. Authentication is still deferred.
