import type { EmailAddress, MessageId, ThreadId } from '@mailbox/core'

export interface Authentication {
  dkim: string | null
  dmarc: string | null
  spf: string | null
}

export interface StoredAttachment {
  contentType: string
  filename: string
  id: string
  sizeInBytes: number
}

export interface StoredMessage {
  attachments: readonly StoredAttachment[]
  authentication: Authentication | null
  cc: readonly EmailAddress[]
  createdAt: string
  failureReason: string | null
  from: { address: EmailAddress; name: string | null }
  html: string | null
  id: MessageId
  // Received mail a program sent: an out-of-office reply, list or bulk mail.
  isAutomatic: boolean
  // A failed send that may still have reached the recipient.
  isOutcomeUncertain: boolean
  isParsed: boolean
  // True when the text or the HTML was cut at 500 KB.
  isTruncated: boolean
  // When a send last claimed the message. Null for one never sent.
  queuedAt: string | null
  // Where replies to a received message go, when it says so. Empty otherwise.
  replyTo: readonly EmailAddress[]
  rfcMessageId: string | null
  sentAt: string | null
  state: 'draft' | 'failed' | 'queued' | 'received' | 'sent'
  subject: string
  text: string
  to: readonly EmailAddress[]
}

export interface StoredMessageDetails {
  attachments: readonly (StoredAttachment & { storageKey: string })[]
  // Only for the outcome of a send: the queued_at of the claim it belongs
  // to. The save then applies only while the row is still queued with that
  // claim, so a stalled attempt cannot overwrite a later one.
  claimedAt?: string
  authentication: Authentication | null
  // The person who wrote an outgoing message. Null for received mail.
  createdBy: EmailAddress | null
  inReplyTo: string | null
  // Only for received mail: a program sent it (an out-of-office reply, list
  // or bulk mail). Missing means false.
  isAutomatic?: boolean
  // Only for received mail: the From header could not be read, so the sender
  // is the envelope sender or unknown@unknown.invalid. Such a sender is not a
  // contact. Missing means false.
  isFallbackSender?: boolean
  // Only for a failed message: the send may have reached the recipient.
  // Missing means false.
  isOutcomeUncertain?: boolean
  // R2 key of the raw message. Null for outgoing mail.
  rawKey: string | null
  references: readonly string[]
  // Only for received mail: the Reply-To addresses. Missing means none.
  replyTo?: readonly EmailAddress[]
  // The Message-ID header. Null when the message has none.
  rfcMessageId: string | null
}

export interface ThreadSummary {
  id: ThreadId
  isRead: boolean
  lastMessageAt: string
  // Distinct sender names (or addresses when there is no name), oldest first.
  participants: readonly string[]
  subject: string
}

export interface ThreadWithMessages {
  id: ThreadId
  isArchived: boolean
  isRead: boolean
  mailbox: EmailAddress
  // Oldest first.
  messages: readonly StoredMessage[]
  subject: string
}
