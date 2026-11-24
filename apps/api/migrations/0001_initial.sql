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

-- Apps that send transactional mail. client_id is the client id of the app's
-- Access service token; null until deploy has created it. series_from and
-- series_postal_address are both set when the app may enrol people in
-- series, and both null when it may not.
CREATE TABLE apps (
  name TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  client_id TEXT UNIQUE,
  series_from TEXT,
  series_postal_address TEXT,
  CHECK ((series_from IS NULL) = (series_postal_address IS NULL))
);
-- statement-breakpoint

-- Settings of the whole deployment, one row each. series_provider: the
-- provider series go through ('resend'); no row when none is set up.
-- series_blocked_reason and series_blocked_at: why and since when the
-- scheduler stopped because of the provider account (no key, a refused key
-- or domain, a used-up quota); no rows once the pause ends.
-- series_last_blocked_at and series_unblocked_at: when the last pause began
-- and ended; the time a pause took does not make a step too late.
-- series_sweep_after: the last stored key under series/ the daily sweep of
-- left-over bodies looked at.
CREATE TABLE deployment_settings (
  name TEXT PRIMARY KEY CHECK (
    name IN (
      'series_blocked_at',
      'series_blocked_reason',
      'series_last_blocked_at',
      'series_provider',
      'series_sweep_after',
      'series_unblocked_at'
    )
  ),
  value TEXT NOT NULL
);
-- statement-breakpoint

CREATE TABLE app_senders (
  app_name TEXT NOT NULL,
  address TEXT NOT NULL,
  PRIMARY KEY (app_name, address)
);
-- statement-breakpoint

CREATE TABLE app_viewers (
  app_name TEXT NOT NULL,
  person_email TEXT NOT NULL,
  PRIMARY KEY (app_name, person_email)
);
-- statement-breakpoint

CREATE INDEX app_viewers_by_person ON app_viewers (person_email);
-- statement-breakpoint

-- One row per message an app sent. Rows outlive their app: removing an app
-- keeps them, and they are visible again if the app is added back under the
-- same name. The HTML and text are in R2 until body_expired is 1.
CREATE TABLE transactional_messages (
  id TEXT PRIMARY KEY,
  app_name TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  -- SHA-256 of from, to, reply-to, subject, HTML, text and template name, so
  -- a key used again for a different message is refused.
  content_hash TEXT NOT NULL,
  from_address TEXT NOT NULL,
  to_address TEXT NOT NULL,
  reply_to TEXT,
  subject TEXT NOT NULL,
  template_name TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('failed', 'queued', 'sent')),
  -- 1 when a send failed in a way that does not show whether the provider
  -- accepted the mail. A retry with the same key needs allowDuplicate.
  outcome_uncertain INTEGER NOT NULL DEFAULT 0,
  failure_reason TEXT,
  provider_message_id TEXT,
  body_expired INTEGER NOT NULL DEFAULT 0,
  -- When the bodies were last written: the first send, or a retry after the
  -- daily run expired them. They are kept 30 days from then. Null means
  -- created_at.
  body_written_at TEXT,
  created_at TEXT NOT NULL,
  -- When a send last claimed the row. A row that stays queued for more than
  -- 5 minutes counts as failed and uncertain.
  queued_at TEXT NOT NULL,
  sent_at TEXT,
  UNIQUE (app_name, idempotency_key)
);
-- statement-breakpoint

CREATE INDEX transactional_messages_by_app ON transactional_messages (app_name, created_at DESC, id);
-- statement-breakpoint

-- The rows whose bodies the daily sweep still has to expire, oldest first.
CREATE INDEX transactional_messages_by_age ON transactional_messages (created_at)
WHERE body_expired = 0;
-- statement-breakpoint

-- One row per person an app enrolled in a series. The row is written last,
-- after the bodies and the steps: it is what makes an enrolment exist.
-- Steps without their enrolment row are invisible and are cleaned up by the
-- request that wrote them. domain is the app's domain at enrolment; the bodies
-- are under series/<domain>/<id>/. ended_at is when the enrolment left
-- active; its bodies are deleted 30 days later.
CREATE TABLE enrollments (
  id TEXT PRIMARY KEY,
  app_name TEXT NOT NULL,
  key TEXT NOT NULL,
  series_name TEXT NOT NULL,
  to_address TEXT NOT NULL,
  domain TEXT NOT NULL,
  -- SHA-256 of the series name, the recipient and every step, so a key used
  -- again for a different enrolment is refused.
  content_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'cancelled', 'finished', 'unsubscribed')),
  body_expired INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  ended_at TEXT,
  UNIQUE (app_name, key)
);
-- statement-breakpoint

CREATE INDEX enrollments_by_app ON enrollments (app_name, created_at DESC, id);
-- statement-breakpoint

CREATE INDEX enrollments_by_recipient ON enrollments (app_name, to_address);
-- statement-breakpoint

-- The enrolments whose bodies the daily run still has to delete.
CREATE INDEX enrollments_ended ON enrollments (ended_at)
WHERE body_expired = 0 AND ended_at IS NOT NULL;
-- statement-breakpoint

-- The mails of an enrolment. scheduled: waits for due_at. queued: the
-- scheduler claimed it and is sending it; a step queued for more than 5
-- minutes counts as failed and uncertain and is never sent again. skipped:
-- the enrolment was cancelled or the person unsubscribed before it went out.
CREATE TABLE enrollment_steps (
  id TEXT PRIMARY KEY,
  enrollment_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  due_at TEXT NOT NULL,
  subject TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('failed', 'queued', 'scheduled', 'sent', 'skipped')),
  outcome_uncertain INTEGER NOT NULL DEFAULT 0,
  failure_reason TEXT,
  provider_message_id TEXT,
  queued_at TEXT,
  sent_at TEXT,
  -- How often the step was put back for a reason that may pass (the
  -- provider's 429, a step that could not be prepared), 15 minutes later each
  -- time. After 5 it fails.
  attempts INTEGER NOT NULL DEFAULT 0,
  -- When the row was written. Rows of an enrolment that never got its row
  -- are removed by the daily run after 24 hours.
  created_at TEXT NOT NULL,
  UNIQUE (enrollment_id, position)
);
-- statement-breakpoint

CREATE INDEX enrollment_steps_due ON enrollment_steps (due_at)
WHERE state = 'scheduled';
-- statement-breakpoint

CREATE INDEX enrollment_steps_queued ON enrollment_steps (queued_at)
WHERE state = 'queued';
-- statement-breakpoint

-- Addresses that unsubscribed from an app's series. Transactional mail still
-- goes to them.
CREATE TABLE suppressions (
  app_name TEXT NOT NULL,
  address TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('unsubscribed')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (app_name, address)
);
-- statement-breakpoint

CREATE INDEX suppressions_by_age ON suppressions (app_name, created_at DESC, address);
-- statement-breakpoint

-- Who allowed an address to get an app's series again, and when. Written
-- before the suppression is deleted, so no removal goes unrecorded.
CREATE TABLE suppression_removals (
  id TEXT PRIMARY KEY,
  app_name TEXT NOT NULL,
  address TEXT NOT NULL,
  removed_by TEXT NOT NULL,
  removed_at TEXT NOT NULL
);
-- statement-breakpoint

-- One token per app and address, made before the first series mail to it.
-- The token is 32 random bytes, base64url.
CREATE TABLE unsubscribe_tokens (
  token TEXT PRIMARY KEY,
  app_name TEXT NOT NULL,
  address TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (app_name, address)
);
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
  -- Received mail a program sent. 'reply': an automatic reply, such as an
  -- out-of-office reply (Auto-Submitted other than "no", or Precedence
  -- auto_reply); it does not turn a contacted address into replied. 'list':
  -- list or bulk mail (Precedence bulk, junk or list alone); a person
  -- answering through a list still replies. Null: a person wrote it.
  automatic_kind TEXT CHECK (automatic_kind IN ('list', 'reply')),
  -- 1 for received mail whose From could not be read: from_address is the
  -- envelope sender or unknown@unknown.invalid, which is never a contact.
  is_fallback_sender INTEGER NOT NULL DEFAULT 0,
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

-- The messages whose save stopped after the message row. The daily run
-- finishes them (maintenance/finish-interrupted-saves.ts).
CREATE INDEX messages_not_thread_updated ON messages (sequence) WHERE thread_updated = 0;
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
-- statement-breakpoint

-- The outside addresses of a message: the sender of a received message
-- ('from'), the To and Cc recipients of an outgoing one ('to'). An address
-- that is a mailbox of this deployment is not an outside address. saveMessage
-- writes these rows and replaces them when it saves the message again. The
-- contacts of a mailbox are worked out from these rows alone, so a list never
-- reads message bodies: "sent_or_received_at" is the message's time, and
-- "counts" is 1 only once the message row exists and is sent ('to') or
-- received ('from'). saveMessage sets both from the message row after it
-- wrote it (see thread-repository.ts). Rows of a message that was never saved
-- are removed by the daily run after a day.
CREATE TABLE message_parties (
  message_id TEXT NOT NULL,
  mailbox_address TEXT NOT NULL,
  address TEXT NOT NULL,
  -- The display name the message gave. Only received mail has one.
  name TEXT,
  direction TEXT NOT NULL CHECK (direction IN ('from', 'to')),
  sent_or_received_at TEXT NOT NULL,
  counts INTEGER NOT NULL DEFAULT 0 CHECK (counts IN (0, 1)),
  -- 1 for the sender of an automatic reply (messages.automatic_kind =
  -- 'reply'). Such a row is still received mail, but it is not the contact
  -- writing back: the Wrote back filter and the end of Waiting for reply
  -- leave it out.
  is_automatic_reply INTEGER NOT NULL DEFAULT 0 CHECK (is_automatic_reply IN (0, 1)),
  PRIMARY KEY (message_id, address)
);
-- statement-breakpoint

-- The contact list groups the counting rows of one mailbox by address, in
-- time order.
CREATE INDEX message_parties_by_contact
ON message_parties (mailbox_address, counts, address, sent_or_received_at);
-- statement-breakpoint

-- The parties of mail stored before this table existed. On a new database
-- there is no mail yet and this inserts nothing.
INSERT OR IGNORE INTO message_parties (
  message_id, mailbox_address, address, name, direction, sent_or_received_at, counts,
  is_automatic_reply
)
SELECT id, mailbox_address, from_address, from_name, 'from',
  coalesce(sent_at, created_at), 1, automatic_kind IS 'reply'
FROM messages
WHERE state = 'received'
  AND is_fallback_sender = 0
  AND from_address NOT IN (SELECT address FROM mailboxes)
UNION
SELECT messages.id, messages.mailbox_address, recipient.value, NULL, 'to',
  coalesce(messages.sent_at, messages.created_at), messages.state = 'sent', 0
FROM messages, json_each(messages.to_json) AS recipient
WHERE messages.state <> 'received'
  AND recipient.value NOT IN (SELECT address FROM mailboxes)
UNION
SELECT messages.id, messages.mailbox_address, recipient.value, NULL, 'to',
  coalesce(messages.sent_at, messages.created_at), messages.state = 'sent', 0
FROM messages, json_each(messages.cc_json) AS recipient
WHERE messages.state <> 'received'
  AND recipient.value NOT IN (SELECT address FROM mailboxes);
-- statement-breakpoint

-- What the people of a mailbox noted about one outside address. No row means
-- status 'none' and an empty note. updated_by is null when the status was
-- changed automatically (contacted becomes replied when they write back).
CREATE TABLE contact_notes (
  mailbox_address TEXT NOT NULL,
  address TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('contacted', 'customer', 'interested', 'none', 'not interested', 'replied')
  ),
  note TEXT NOT NULL DEFAULT '',
  -- When the note was last written; null while it never was. A note is
  -- written only over the version the writer saw.
  note_updated_at TEXT,
  updated_by TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (mailbox_address, address)
);
-- statement-breakpoint

-- Saved pieces of text of a mailbox, shared by everyone with access to it.
-- Placeholders such as {{firstName}} are plain text here; the web app fills
-- them in when a snippet is inserted. A name is unique in its mailbox
-- without regard to case or Unicode form (name_key); the API makes each run
-- of spaces in it one space.
CREATE TABLE snippets (
  id TEXT PRIMARY KEY,
  mailbox_address TEXT NOT NULL,
  name TEXT NOT NULL,
  -- The name as it is compared: NFKC, lower case (non-ASCII letters too),
  -- each run of whitespace one space (snippetNameKey in snippet-queries.ts).
  -- Two names with the same key are the same name.
  name_key TEXT NOT NULL,
  text TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (mailbox_address, name_key)
);
