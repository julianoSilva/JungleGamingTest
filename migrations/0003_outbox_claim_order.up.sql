-- Match the publisher's oldest-first LIMIT 1 scan without sorting the backlog.
-- Eligibility remains a filter so future retries and active leases are still skipped.
CREATE INDEX outbox_claim_order ON wagering.outbox_messages(occurred_at, id) WHERE published_at IS NULL;
DROP INDEX wagering.outbox_due;
