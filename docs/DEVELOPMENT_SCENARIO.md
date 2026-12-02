# Persistent development scenario

Use this when you want to inspect realistic data in the existing development database after the API and worker have processed it. The isolated regression suites continue to create and remove their own test infrastructure.

```powershell
bun run app:up
bun run test:development
```

The command targets the configured loopback PostgreSQL database named `wagering`, the localhost API and the local SQS emulator. It requires the existing Keycloak realm/operator/provider credentials from `.env`. It authenticates through the hosted operator S256 flow and provider client credentials; it does not reset credentials or change the realm. Trusted database access grants provider-a access only to the three new wallets. Business operations go through the real authenticated API and SQS worker. Direct database reads verify outcomes; SQL does not fabricate financial records.

Each run creates fresh player/wallet IDs and a `dev-<UUID>` marker, retains all records, and saves a token-free report under `logs/development/<runId>.json`. There are no migrations, table resets, queue purges, event receives or automatic cleanup. Running it again adds another three wallets. If a run fails, its partial records and report remain for diagnosis; a subsequent run starts with a new marker rather than resuming that run.

| Wallet label | Exercised behavior | Final balance |
| --- | --- | --- |
| mixed operations | BET, WIN, LOSS, REFUND, ROLLBACK; historical replay after later movements; changed-payload conflict; insufficient-funds rejection | 80.00 BRL |
| competing bets | Two simultaneous 80.00 bets against 100.00; one processes and the other is rejected | 20.00 BRL |
| queued out-of-order reference | REFUND reaches the worker before its BET; durable pending-reference continuation; queued WIN; inbox and outbox processing | 112.50 BRL |

Each successful run asserts **15 transactions** (including three OPENING records), **12 immutable ledger entries**, **3 inbox records**, **28 published outbox events**, and consistent reconciliation for all three wallets. No changes to existing wallets are part of the scenario. The worker continues its ordinary processing of other existing queued work.

## Inspect PostgreSQL

Connect to `localhost:5432`, database/user/password `wagering`, schema `wagering`, or open psql:

```powershell
docker compose exec postgres psql -U wagering -d wagering
```

The report prints the three wallet IDs. To find all wallets from development scenarios:

```sql
SELECT id, player_id, balance, currency, version
FROM wagering.wallets
WHERE id IN (
  SELECT wallet_id FROM wagering.wager_transactions
  WHERE game_id = 'development-scenario'
)
ORDER BY created_at DESC;
```

For one wallet, replace the sample ID with an ID from the report:

```sql
SELECT kind, status, amount, failure_code, external_transaction_id,
       reference_external_transaction_id, result
FROM wagering.wager_transactions
WHERE wallet_id = 'REPLACE-WITH-WALLET-UUID'
ORDER BY created_at, id;

SELECT direction, amount, balance_before, balance_after, transaction_id
FROM wagering.wallet_ledger_entries
WHERE wallet_id = 'REPLACE-WITH-WALLET-UUID'
ORDER BY created_at, id;

SELECT event_type, published_at, attempts, payload
FROM wagering.outbox_messages
WHERE aggregate_id = 'REPLACE-WITH-WALLET-UUID'
ORDER BY occurred_at, id;
```

Find the queued deliveries for a particular run by replacing the marker from its report:

```sql
SELECT consumer_name, message_id, received_at, processed_at
FROM wagering.inbox_messages
WHERE message_id LIKE 'dev-REPLACE-WITH-RUN-UUID:%'
ORDER BY received_at;
```

Reference continuation changes the queued refund from `PENDING_REFERENCE` to `PROCESSED`; the final transaction shows the resolved state, while its pending and processed events remain in the outbox. Idempotent replay/conflict does not add financial rows. Sent events remain in the existing events queue for downstream processing; this command only checks publication and never consumes that shared queue.
