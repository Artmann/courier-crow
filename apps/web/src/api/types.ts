// Mirrors `Me` in apps/api/src/reading/reading-api.ts (GET /api/me).
export type MailboxState = 'active' | 'archived'

export type MailboxSummary = {
  address: string
  state: MailboxState
  unreadCount: number
}

export type Me = {
  email: string
  mailboxes: MailboxSummary[]
  name: string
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
