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
