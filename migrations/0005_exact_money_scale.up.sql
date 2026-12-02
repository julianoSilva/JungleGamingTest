-- A NUMERIC(p,2) typmod rounds before CHECK constraints or row triggers can see
-- the input. Unconstrained NUMERIC preserves it so excessive scale is rejected.
-- Existing nonnegative/range constraints retain the NUMERIC(20,2) capacity.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE wagering.wallets
  ALTER COLUMN balance TYPE numeric,
  ALTER COLUMN balance SET DEFAULT 0.00,
  ADD CONSTRAINT wallets_balance_scale CHECK (scale(balance) <= 2);

ALTER TABLE wagering.wager_transactions
  ALTER COLUMN amount TYPE numeric,
  ADD CONSTRAINT wager_amount_scale CHECK (scale(amount) <= 2);

ALTER TABLE wagering.wallet_ledger_entries
  ALTER COLUMN amount TYPE numeric,
  ALTER COLUMN balance_before TYPE numeric,
  ALTER COLUMN balance_after TYPE numeric,
  ADD CONSTRAINT ledger_amount_scale CHECK (scale(amount) <= 2),
  ADD CONSTRAINT ledger_balance_before_scale CHECK (scale(balance_before) <= 2),
  ADD CONSTRAINT ledger_balance_after_scale CHECK (scale(balance_after) <= 2);
