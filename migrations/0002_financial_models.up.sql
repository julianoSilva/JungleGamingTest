CREATE TABLE wagering.wallets (
  id uuid PRIMARY KEY,
  player_id uuid NOT NULL,
  currency varchar(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  balance numeric(20,2) NOT NULL DEFAULT 0 CHECK (balance >= 0 AND balance <= 999999999999999999.99),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (player_id, currency),
  UNIQUE (id, player_id, currency),
  UNIQUE (id, currency)
);

CREATE TABLE wagering.wager_transactions (
  id uuid PRIMARY KEY,
  provider_id text NOT NULL CHECK (length(provider_id) > 0),
  external_transaction_id text NOT NULL CHECK (length(external_transaction_id) > 0),
  idempotency_key text NOT NULL UNIQUE CHECK (length(idempotency_key) > 0),
  payload_hash char(64) NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  wallet_id uuid NOT NULL,
  player_id uuid NOT NULL,
  currency varchar(3) NOT NULL,
  round_id text NOT NULL,
  game_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
  amount numeric(20,2) NOT NULL CHECK (amount <= 999999999999999999.99),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
  reference_external_transaction_id text,
  reference_transaction_id uuid,
  failure_code text,
  result jsonb,
  reference_attempts integer NOT NULL DEFAULT 0 CHECK (reference_attempts >= 0),
  next_attempt_at timestamptz,
  reference_expires_at timestamptz,
  created_at timestamptz NOT NULL,
  processed_at timestamptz,
  UNIQUE (provider_id, external_transaction_id),
  UNIQUE (id, wallet_id, currency),
  UNIQUE (id, provider_id, player_id, wallet_id, currency, round_id),
  FOREIGN KEY (wallet_id, player_id, currency) REFERENCES wagering.wallets(id, player_id, currency),
  FOREIGN KEY (reference_transaction_id, provider_id, player_id, wallet_id, currency, round_id)
    REFERENCES wagering.wager_transactions(id, provider_id, player_id, wallet_id, currency, round_id),
  CHECK ((kind = 'LOSS' AND amount = 0) OR (kind <> 'LOSS' AND amount > 0)),
  CHECK (kind NOT IN ('REFUND', 'ROLLBACK') OR reference_external_transaction_id IS NOT NULL),
  CHECK (kind NOT IN ('BET', 'OPENING') OR reference_external_transaction_id IS NULL),
  CHECK (reference_transaction_id IS NULL OR reference_transaction_id <> id),
  CHECK (reference_transaction_id IS NULL OR reference_external_transaction_id IS NOT NULL),
  CHECK ((status = 'PROCESSED') = (processed_at IS NOT NULL)),
  CHECK ((status IN ('REJECTED', 'FAILED')) = (failure_code IS NOT NULL)),
  CHECK (status <> 'PENDING_REFERENCE' OR reference_external_transaction_id IS NOT NULL),
  CHECK (status <> 'PROCESSED' OR reference_external_transaction_id IS NULL OR reference_transaction_id IS NOT NULL)
);

-- Each reversal type can succeed once. A rejected reversal does not consume the slot.
CREATE UNIQUE INDEX wager_one_reversal_per_type ON wagering.wager_transactions(reference_transaction_id, kind)
  WHERE status = 'PROCESSED' AND kind IN ('REFUND', 'ROLLBACK');
CREATE UNIQUE INDEX wager_one_opening ON wagering.wager_transactions(wallet_id) WHERE kind = 'OPENING';
CREATE INDEX wager_wallet_history ON wagering.wager_transactions(wallet_id, created_at, id);
CREATE INDEX wager_reference_due ON wagering.wager_transactions(next_attempt_at, id) WHERE status = 'PENDING_REFERENCE';

CREATE TABLE wagering.wallet_ledger_entries (
  id uuid PRIMARY KEY,
  wallet_id uuid NOT NULL,
  transaction_id uuid NOT NULL,
  direction text NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
  amount numeric(20,2) NOT NULL CHECK (amount > 0 AND amount <= 999999999999999999.99),
  currency varchar(3) NOT NULL,
  balance_before numeric(20,2) NOT NULL CHECK (balance_before >= 0 AND balance_before <= 999999999999999999.99),
  balance_after numeric(20,2) NOT NULL CHECK (balance_after >= 0 AND balance_after <= 999999999999999999.99),
  created_at timestamptz NOT NULL,
  UNIQUE (wallet_id, transaction_id),
  FOREIGN KEY (wallet_id, currency) REFERENCES wagering.wallets(id, currency),
  FOREIGN KEY (transaction_id, wallet_id, currency) REFERENCES wagering.wager_transactions(id, wallet_id, currency),
  CHECK (balance_after = balance_before + CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END)
);
CREATE INDEX ledger_wallet_cursor ON wagering.wallet_ledger_entries(wallet_id, created_at, id);

CREATE TABLE wagering.inbox_messages (
  consumer_name text NOT NULL,
  message_id text NOT NULL,
  payload_hash char(64) NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  received_at timestamptz NOT NULL,
  processed_at timestamptz,
  PRIMARY KEY (consumer_name, message_id)
);

CREATE TABLE wagering.outbox_messages (
  id uuid PRIMARY KEY,
  aggregate_id uuid NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  occurred_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz,
  published_at timestamptz,
  lease_token uuid,
  leased_until timestamptz,
  CHECK ((lease_token IS NULL) = (leased_until IS NULL))
);
CREATE INDEX outbox_due ON wagering.outbox_messages(next_attempt_at, occurred_at, id) WHERE published_at IS NULL;

CREATE FUNCTION wagering.reject_ledger_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Ledger entries are immutable' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER ledger_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON wagering.wallet_ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION wagering.reject_ledger_mutation();

CREATE FUNCTION wagering.protect_wallet() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.version <> 1 THEN RAISE EXCEPTION 'Wallet version must start at 1' USING ERRCODE = '23514'; END IF;
  ELSE
    IF ROW(NEW.id, NEW.player_id, NEW.currency, NEW.created_at) IS DISTINCT FROM ROW(OLD.id, OLD.player_id, OLD.currency, OLD.created_at) THEN
      RAISE EXCEPTION 'Wallet identity is immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.version <> OLD.version + (CASE WHEN NEW.balance <> OLD.balance THEN 1 ELSE 0 END) THEN
      RAISE EXCEPTION 'Wallet version must change only with balance' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER wallet_state BEFORE INSERT OR UPDATE ON wagering.wallets FOR EACH ROW EXECUTE FUNCTION wagering.protect_wallet();

CREATE FUNCTION wagering.protect_transaction() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('PROCESSED', 'REJECTED', 'FAILED') THEN
    RAISE EXCEPTION 'Terminal transaction is immutable' USING ERRCODE = '23514';
  END IF;
  IF ROW(NEW.id, NEW.provider_id, NEW.external_transaction_id, NEW.idempotency_key, NEW.payload_hash,
    NEW.wallet_id, NEW.player_id, NEW.currency, NEW.round_id, NEW.game_id, NEW.kind, NEW.amount,
    NEW.reference_external_transaction_id, NEW.created_at)
    IS DISTINCT FROM ROW(OLD.id, OLD.provider_id, OLD.external_transaction_id, OLD.idempotency_key, OLD.payload_hash,
    OLD.wallet_id, OLD.player_id, OLD.currency, OLD.round_id, OLD.game_id, OLD.kind, OLD.amount,
    OLD.reference_external_transaction_id, OLD.created_at) THEN
    RAISE EXCEPTION 'Transaction business payload is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'PENDING_REFERENCE' AND NEW.status = 'PENDING' THEN
    RAISE EXCEPTION 'Cannot return to PENDING' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER transaction_state BEFORE UPDATE ON wagering.wager_transactions FOR EACH ROW EXECUTE FUNCTION wagering.protect_transaction();

-- Deferred checks see the final SQL transaction, allowing insertion/update in any order.
CREATE FUNCTION wagering.check_wallet_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid; stored numeric; calculated numeric;
BEGIN
  IF TG_TABLE_NAME = 'wallets' THEN target := NEW.id; ELSE target := NEW.wallet_id; END IF;
  SELECT balance INTO stored FROM wagering.wallets WHERE id = target FOR UPDATE;
  SELECT COALESCE(sum(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END), 0)
    INTO calculated FROM wagering.wallet_ledger_entries WHERE wallet_id = target;
  IF stored IS DISTINCT FROM calculated THEN
    RAISE EXCEPTION 'Wallet balance differs from ledger' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER wallet_ledger_consistent AFTER INSERT OR UPDATE ON wagering.wallets
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wagering.check_wallet_ledger();
CREATE CONSTRAINT TRIGGER ledger_wallet_consistent AFTER INSERT ON wagering.wallet_ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wagering.check_wallet_ledger();

CREATE FUNCTION wagering.check_transaction_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE tx wagering.wager_transactions; ref wagering.wager_transactions; entry wagering.wallet_ledger_entries; expected text; target uuid;
BEGIN
  IF TG_TABLE_NAME = 'wager_transactions' THEN target := NEW.id; ELSE target := NEW.transaction_id; END IF;
  SELECT * INTO tx FROM wagering.wager_transactions WHERE id = target;
  SELECT * INTO entry FROM wagering.wallet_ledger_entries WHERE transaction_id = target AND wallet_id = tx.wallet_id;
  IF tx.status = 'PROCESSED' AND tx.reference_transaction_id IS NOT NULL THEN
      SELECT * INTO ref FROM wagering.wager_transactions WHERE id = tx.reference_transaction_id;
      IF ref.status <> 'PROCESSED' OR ref.external_transaction_id <> tx.reference_external_transaction_id
        OR (tx.kind = 'ROLLBACK' AND ref.kind NOT IN ('BET', 'WIN', 'REFUND'))
        OR (tx.kind <> 'ROLLBACK' AND ref.kind <> 'BET')
        OR (tx.kind IN ('REFUND', 'ROLLBACK') AND ref.amount <> tx.amount) THEN
        RAISE EXCEPTION 'Invalid processed reference' USING ERRCODE = '23514';
      END IF;
  END IF;
  IF tx.status = 'PROCESSED' AND tx.kind <> 'LOSS' THEN
    expected := CASE WHEN tx.kind = 'BET' THEN 'DEBIT' ELSE 'CREDIT' END;
    IF tx.kind = 'ROLLBACK' THEN expected := CASE WHEN ref.kind = 'BET' THEN 'CREDIT' ELSE 'DEBIT' END; END IF;
    IF entry.id IS NULL OR entry.amount <> tx.amount OR entry.direction <> expected THEN
      RAISE EXCEPTION 'Processed transaction needs a matching ledger entry' USING ERRCODE = '23514';
    END IF;
  ELSIF entry.id IS NOT NULL THEN
    RAISE EXCEPTION 'Only processed financial transactions have ledger entries' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER transaction_ledger_consistent AFTER INSERT OR UPDATE ON wagering.wager_transactions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wagering.check_transaction_ledger();
CREATE CONSTRAINT TRIGGER ledger_transaction_consistent AFTER INSERT ON wagering.wallet_ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wagering.check_transaction_ledger();
