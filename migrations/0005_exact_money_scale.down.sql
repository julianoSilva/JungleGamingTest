-- All stored values already satisfy scale/range checks: restoring the typmod
-- cannot round valid data. The previous schema's input-rounding behavior returns.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE wagering.wallet_ledger_entries
  DROP CONSTRAINT ledger_amount_scale,
  DROP CONSTRAINT ledger_balance_before_scale,
  DROP CONSTRAINT ledger_balance_after_scale,
  ALTER COLUMN amount TYPE numeric(20,2),
  ALTER COLUMN balance_before TYPE numeric(20,2),
  ALTER COLUMN balance_after TYPE numeric(20,2);

ALTER TABLE wagering.wager_transactions
  DROP CONSTRAINT wager_amount_scale,
  ALTER COLUMN amount TYPE numeric(20,2);

ALTER TABLE wagering.wallets
  DROP CONSTRAINT wallets_balance_scale,
  ALTER COLUMN balance TYPE numeric(20,2),
  ALTER COLUMN balance SET DEFAULT 0;
