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

// Mirrors apps/api/src/delivery/delivery-problem.ts.
export type DeliveryProblemKind = 'blocked' | 'bounced' | 'complained' | 'failed'

export type DeliveryProblem = {
  // What the recipient's server answered.
  detail: string | null
  // Trying again cannot help.
  isPermanent: boolean
  kind: DeliveryProblemKind
  occurredAt: string
  recipient: string
}

// Mirrors the app log endpoints in apps/api/src/transactional/app-log-api.ts
// (GET /api/apps/:name/messages and /api/apps/:name/messages/:id). A message
// whose send never finished comes as failed and uncertain.
export type AppLogFilter = 'all' | 'failed'

export type AppMessageState = 'failed' | 'queued' | 'sent'

export type AppLogEntry = {
  createdAt: string
  // Why a sent message did not arrive, or that it was marked as spam. Absent
  // from older servers.
  deliveryProblemKind?: DeliveryProblemKind | null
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

export type AppMessage = Omit<AppLogEntry, 'deliveryProblemKind'> & {
  // Absent from older servers.
  deliveryProblems?: DeliveryProblem[]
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
// (GET /api/threads).
export type ThreadSummary = {
  hasAttachments: boolean
  id: string
  isArchived: boolean
  isRead: boolean
  lastMessageAt: string
  mailbox: string
  // Drafts do not count.
  messageCount: number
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
  // Recipients who did not get a sent message, or marked it as spam. Absent
  // from older servers.
  deliveryProblems?: DeliveryProblem[]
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

// GET /api/mailboxes/:address/contacts/:contactAddress: what was written with
// one person, and the first 50 threads with them, the latest first. Only what
// the app shows of it.
export type ContactDetails = {
  contact: {
    firstContactAt: string
    name: string | null
    receivedCount: number
    sentCount: number
    wroteFirst: 'contact' | 'mailbox'
  }
  threads: { id: string; lastMessageAt: string; subject: string }[]
}

// GET /api/mailboxes/:address/outreach-today: addresses written to for the
// first time today (UTC).
export type OutreachToday = {
  newAddressesToday: number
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
