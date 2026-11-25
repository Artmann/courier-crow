// Mirrors `Me` in apps/api/src/reading/reading-api.ts (GET /api/me).
export type MailboxState = 'active' | 'archived'

export type MailboxSummary = {
  address: string
  state: MailboxState
  unreadCount: number
}

// An app whose log the person may read. Mirrors `AppSummary` in
// apps/api/src/transactional/app-log-api.ts.
export type AppSummary = {
  domain: string
  name: string
}

export type Me = {
  // Absent from older servers.
  apps?: AppSummary[]
  // app.branding: the name of the app and its accent colour (null for the
  // app's own). Absent from older servers.
  branding?: { accentColor: string | null; name: string }
  email: string
  mailboxes: MailboxSummary[]
  name: string
}

// Mirrors the app log endpoints in apps/api/src/transactional/app-log-api.ts
// (GET /api/apps/:name/messages and /api/apps/:name/messages/:id). A message
// whose send never finished comes as failed and uncertain.
export type AppLogFilter = 'all' | 'failed'

export type AppMessageState = 'failed' | 'queued' | 'sent'

export type AppLogEntry = {
  createdAt: string
  id: string
  isOutcomeUncertain: boolean
  state: AppMessageState
  subject: string
  templateName: string
  to: string
}

export type AppLogPage = {
  messages: AppLogEntry[]
  nextCursor: string | null
}

export type AppMessage = AppLogEntry & {
  failureReason: string | null
  from: string
  // Null once the stored content is gone, after 30 days.
  html: string | null
  idempotencyKey: string
  isBodyExpired: boolean
  notice: string | null
  replyTo: string | null
  sentAt: string | null
  text: string | null
}

// Mirrors the series endpoints in apps/api/src/series/app-series-api.ts
// (GET /api/apps/:name/enrollments, /api/apps/:name/enrollments/:id and
// /api/apps/:name/suppressions). A step whose send never finished comes as
// failed and uncertain.
export type EnrollmentState = 'active' | 'cancelled' | 'finished' | 'unsubscribed'

export type EnrollmentStepState = 'failed' | 'queued' | 'scheduled' | 'sent' | 'skipped'

export type EnrollmentEntry = {
  createdAt: string
  id: string
  key: string
  // Null when no step is left to send.
  nextStepAt: string | null
  series: string
  state: EnrollmentState
  to: string
}

export type EnrollmentPage = {
  enrollments: EnrollmentEntry[]
  nextCursor: string | null
  // Set while series are paused because of the provider account. Absent
  // from older servers.
  pause?: { reason: string; since: string } | null
}

export type EnrollmentStep = {
  dueAt: string
  failureReason: string | null
  // Null once the stored content is gone, 30 days after the enrolment ended.
  html: string | null
  isOutcomeUncertain: boolean
  notice: string | null
  position: number
  sentAt: string | null
  state: EnrollmentStepState
  subject: string
  text: string | null
}

export type EnrollmentDetails = {
  createdAt: string
  id: string
  isBodyExpired: boolean
  key: string
  series: string
  state: EnrollmentState
  steps: EnrollmentStep[]
  to: string
}

export type SuppressionEntry = {
  address: string
  createdAt: string
  reason: 'unsubscribed'
}

export type SuppressionPage = {
  nextCursor: string | null
  suppressions: SuppressionEntry[]
}

// Mirrors `ThreadList` in apps/api/src/reading/reading-api.ts
// (GET /api/mailboxes/:address/threads). The filter values mirror the
// `filter` query literal on the same endpoint.
export type ThreadFilter = 'archived' | 'open' | 'unread'

export type ThreadSummary = {
  id: string
  isRead: boolean
  lastMessageAt: string
  participants: string[]
  subject: string
}

export type ThreadPage = {
  nextCursor: string | null
  threads: ThreadSummary[]
}

// Mirrors `Thread` and `Message` in apps/api/src/reading/reading-api.ts
// (GET /api/threads/:id).
export type MessageState = 'draft' | 'failed' | 'queued' | 'received' | 'sent'

export type Attachment = {
  contentType: string
  filename: string
  id: string
  sizeInBytes: number
}

export type Authentication = {
  dkim: string | null
  dmarc: string | null
  spf: string | null
}

export type Sender = {
  address: string
  name: string | null
}

export type Message = {
  attachments: Attachment[]
  authentication: Authentication | null
  // Received mail a program sent: 'reply' for an automatic reply such as an
  // out-of-office reply, 'list' for list or bulk mail. Null for mail a person
  // wrote. Absent from older servers.
  automatic?: 'list' | 'reply' | null
  cc: string[]
  createdAt: string
  failureReason: string | null
  from: Sender
  html: string | null
  id: string
  isOutcomeUncertain: boolean
  isParsed: boolean
  isTruncated: boolean
  // What to tell the person about a failed send. Absent from older servers.
  notice?: string | null
  // When a send last claimed the message. Absent from older servers.
  queuedAt?: string | null
  // Where replies go, when a received message says so. Empty otherwise.
  replyTo: string[]
  rfcMessageId: string | null
  sentAt: string | null
  state: MessageState
  subject: string
  text: string
  to: string[]
}

export type Thread = {
  id: string
  isArchived: boolean
  isRead: boolean
  mailbox: string
  messages: Message[]
  subject: string
}

export type ThreadFlags = {
  isArchived?: boolean
  isRead?: boolean
}

// Mirrors `Snippet` in apps/api/src/snippets/snippets-api.ts
// (GET /api/mailboxes/:address/snippets and the writes beside it).
// Placeholders such as {{firstName}} are plain text in it.
export type Snippet = {
  createdAt: string
  createdBy: string
  id: string
  name: string
  text: string
  updatedAt: string
  updatedBy: string
}

export type SnippetBody = {
  name: string
  text: string
}

// A change of a snippet goes with the updatedAt it was opened with.
export type SnippetChange = SnippetBody & { updatedAt: string }

export type SnippetPage = {
  nextCursor: string | null
  snippets: Snippet[]
}

// Mirrors `Contact` in apps/api/src/contacts/contacts-api.ts
// (GET /api/mailboxes/:address/contacts and the endpoints beside it).
export type ContactStatus =
  | 'contacted'
  | 'customer'
  | 'interested'
  | 'none'
  | 'not interested'
  | 'replied'

export type Contact = {
  address: string
  firstContactAt: string
  lastMessageAt: string
  lastReceivedAt: string | null
  lastSentAt: string | null
  name: string | null
  note: string
  // When the note was last written; null while it never was. A save of the
  // note sends back the one it saw.
  noteUpdatedAt: string | null
  receivedCount: number
  sentCount: number
  status: ContactStatus
  wroteFirst: 'contact' | 'mailbox'
}

// all, waiting, replied or status:<status>, as the API takes it.
export type ContactFilter = 'all' | 'replied' | 'waiting' | `status:${ContactStatus}`

export type ContactPage = {
  contacts: Contact[]
  nextCursor: string | null
}

// A note goes with the noteUpdatedAt of the contact as it was last read.
export type ContactChange =
  | { note: string; noteUpdatedAt: string | null }
  | { status: ContactStatus }

// GET /api/mailboxes/:address/outreach-today: addresses written to for the
// first time today (UTC).
export type OutreachToday = {
  newAddressesToday: number
}

export type ContactThread = {
  id: string
  isRead: boolean
  lastMessageAt: string
  subject: string
}

export type ContactDetails = {
  contact: Contact
  // The first 50, the latest first.
  threads: ContactThread[]
}

// Mirrors `OutgoingMessage` and `DraftBody` in
// apps/api/src/sending/sending-api.ts. "notice" holds the text to show the
// person when a send failed, and is null otherwise, as on a thread's messages.
export type DraftBody = {
  attachmentIds: string[]
  cc: string[]
  replyToMessageId?: string
  subject: string
  text: string
  to: string[]
}

export type OutgoingMessage = {
  attachments: Attachment[]
  cc: string[]
  createdAt: string
  failureReason: string | null
  from: Sender
  id: string
  isOutcomeUncertain: boolean
  notice: string | null
  queuedAt: string | null
  rfcMessageId: string | null
  sentAt: string | null
  state: MessageState
  subject: string
  text: string
  threadId: string
  to: string[]
}
