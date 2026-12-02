CREATE TABLE wagering.provider_wallet_access (
  provider_id text NOT NULL CHECK (provider_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  wallet_id uuid NOT NULL REFERENCES wagering.wallets(id) ON DELETE CASCADE,
  granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (provider_id, wallet_id)
);
CREATE INDEX provider_wallet_access_wallet ON wagering.provider_wallet_access(wallet_id);
