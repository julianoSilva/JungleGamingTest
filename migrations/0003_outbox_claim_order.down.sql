CREATE INDEX outbox_due ON wagering.outbox_messages(next_attempt_at, occurred_at, id) WHERE published_at IS NULL;
DROP INDEX wagering.outbox_claim_order;
