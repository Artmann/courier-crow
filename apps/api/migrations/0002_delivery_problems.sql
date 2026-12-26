-- Mail that was sent and then did not arrive, or was marked as spam, one row
-- for each recipient. Cloudflare reports it by the provider's message id,
-- sometimes before the send itself is saved, so a row may have no message
-- yet. The daily run deletes those that never get one.
CREATE TABLE delivery_problems (
  provider_message_id TEXT NOT NULL,
  -- Lower case.
  recipient TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('blocked', 'bounced', 'complained', 'failed')),
  -- 1 when trying again cannot help: the address does not exist, or its
  -- server refuses the mail.
  is_permanent INTEGER NOT NULL DEFAULT 0,
  -- What the recipient's server answered, at most 500 characters.
  detail TEXT,
  occurred_at TEXT NOT NULL,
  PRIMARY KEY (provider_message_id, recipient)
);
-- statement-breakpoint
CREATE INDEX messages_by_provider_id ON messages (provider_message_id)
  WHERE provider_message_id IS NOT NULL;
-- statement-breakpoint
CREATE INDEX transactional_messages_by_provider_id
  ON transactional_messages (provider_message_id)
  WHERE provider_message_id IS NOT NULL;
