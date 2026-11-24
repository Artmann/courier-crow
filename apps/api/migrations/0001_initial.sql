-- Each statement ends with a "statement-breakpoint" comment so the test
-- database can run them one by one. D1 runs the whole file as it is.

CREATE TABLE domains (
  name TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('active'))
);
-- statement-breakpoint

CREATE TABLE mailboxes (
  address TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  -- purging: `mailbox purge` started deleting it. It never becomes active
  -- again; running purge again finishes the job.
  state TEXT NOT NULL CHECK (state IN ('active', 'archived', 'purging'))
);
-- statement-breakpoint

CREATE TABLE people (
  email TEXT PRIMARY KEY,
  name TEXT NOT NULL
);
-- statement-breakpoint

CREATE TABLE mailbox_access (
  mailbox_address TEXT NOT NULL,
  person_email TEXT NOT NULL,
  PRIMARY KEY (mailbox_address, person_email)
);
-- statement-breakpoint

CREATE INDEX mailbox_access_by_person ON mailbox_access (person_email);
-- statement-breakpoint

CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  mailbox_address TEXT NOT NULL,
  subject TEXT NOT NULL,
  last_message_at TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0,
  is_archived INTEGER NOT NULL DEFAULT 0
);
-- statement-breakpoint

CREATE INDEX threads_by_mailbox ON threads (mailbox_address, last_message_at DESC, id);
-- statement-breakpoint

-- "sequence" is an explicit integer key, so the search rows (which use it as
-- their rowid) stay matched to their messages after an export and import.
-- "thread_updated" is 1 once the thread's flags and last_message_at include
-- this message.
CREATE TABLE messages (
  sequence INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  thread_id TEXT NOT NULL,
  mailbox_address TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('draft', 'failed', 'queued', 'received', 'sent')),
  rfc_message_id TEXT,
  in_reply_to TEXT,
  references_json TEXT NOT NULL DEFAULT '[]',
  from_address TEXT NOT NULL,
  from_name TEXT,
  to_json TEXT NOT NULL,
  cc_json TEXT NOT NULL,
  -- The Reply-To addresses of a received message, at most 20.
  reply_to_json TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL,
  text TEXT NOT NULL,
  html TEXT,
  raw_key TEXT,
  is_parsed INTEGER NOT NULL DEFAULT 1,
  is_truncated INTEGER NOT NULL DEFAULT 0,
  thread_updated INTEGER NOT NULL DEFAULT 0,
  authentication_json TEXT,
  provider_message_id TEXT,
  failure_reason TEXT,
  -- 1 when a send failed in a way that does not show whether the provider
  -- accepted the mail (a timeout, a network error). Retry asks first.
  outcome_uncertain INTEGER NOT NULL DEFAULT 0,
  -- When a send last claimed the message (draft or failed to queued). A
  -- message that stays queued for more than 5 minutes can be given up.
  queued_at TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  UNIQUE (mailbox_address, rfc_message_id)
);
-- statement-breakpoint

CREATE INDEX messages_by_thread ON messages (thread_id, created_at, id);
-- statement-breakpoint

CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  mailbox_address TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_in_bytes INTEGER NOT NULL,
  storage_key TEXT NOT NULL,
  -- When an upload came in. Null for the attachments of received mail. An
  -- upload that no message took (message_id = '') for 24 hours is deleted by
  -- the daily sweep.
  uploaded_at TEXT
);
-- statement-breakpoint

CREATE INDEX attachments_by_message ON attachments (message_id);
-- statement-breakpoint

CREATE INDEX attachments_by_mailbox ON attachments (mailbox_address);
-- statement-breakpoint

-- The search row has the same rowid as the message's "sequence", so the
-- triggers find it by rowid and never scan the index. An upsert keeps the
-- sequence. The update trigger runs only when an indexed column is written.
CREATE VIRTUAL TABLE messages_search USING fts5 (
  subject,
  from_address,
  from_name,
  text
);
-- statement-breakpoint

CREATE TRIGGER messages_search_insert AFTER INSERT ON messages
BEGIN
  INSERT INTO messages_search (rowid, subject, from_address, from_name, text)
  VALUES (new.sequence, new.subject, new.from_address, coalesce(new.from_name, ''), new.text);
END;
-- statement-breakpoint

CREATE TRIGGER messages_search_update
AFTER UPDATE OF subject, from_address, from_name, text ON messages
BEGIN
  DELETE FROM messages_search WHERE rowid = old.sequence;
  INSERT INTO messages_search (rowid, subject, from_address, from_name, text)
  VALUES (new.sequence, new.subject, new.from_address, coalesce(new.from_name, ''), new.text);
END;
-- statement-breakpoint

CREATE TRIGGER messages_search_delete AFTER DELETE ON messages
BEGIN
  DELETE FROM messages_search WHERE rowid = old.sequence;
END;
