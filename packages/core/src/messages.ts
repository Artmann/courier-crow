import { Result, Schema, type Brand } from 'effect'

import type { EmailAddress } from './addresses'

export type MessageId = string & Brand.Brand<'MessageId'>
export type ThreadId = string & Brand.Brand<'ThreadId'>

export interface MessageContent {
  cc: readonly EmailAddress[]
  from: { address: EmailAddress; name: string | null }
  id: MessageId
  mailbox: EmailAddress
  subject: string
  text: string
  threadId: ThreadId
  to: readonly EmailAddress[]
}

export type Draft = MessageContent & { state: 'draft' }
export type FailedMessage = MessageContent & { reason: string; state: 'failed' }
export type QueuedMessage = MessageContent & { state: 'queued' }
export type ReceivedMessage = MessageContent & {
  html: string | null
  isParsed: boolean
  receivedAt: Date
  state: 'received'
}
export type SentMessage = MessageContent & {
  providerMessageId: string
  sentAt: Date
  state: 'sent'
}
export type Message =
  | Draft
  | FailedMessage
  | QueuedMessage
  | ReceivedMessage
  | SentMessage

export class SendRefused extends Schema.TaggedError<SendRefused>()(
  'SendRefused',
  { message: Schema.String }
) {}

export interface SendLimits {
  attachmentCount: number
  sizeInBytes: number
}

const maxAttachments = 32
const maxRecipients = 50
const mebibyte = 1024 * 1024
const maxSizeInBytes = 25 * mebibyte

export function markFailed(
  message: QueuedMessage | SentMessage,
  reason: string
): FailedMessage {
  return {
    cc: message.cc,
    from: message.from,
    id: message.id,
    mailbox: message.mailbox,
    reason,
    state: 'failed',
    subject: message.subject,
    text: message.text,
    threadId: message.threadId,
    to: message.to
  }
}

export function markSent(
  message: QueuedMessage,
  providerMessageId: string,
  sentAt: Date
): SentMessage {
  return {
    ...message,
    providerMessageId,
    sentAt,
    state: 'sent'
  }
}

export function queueDraft(
  draft: Draft,
  limits: SendLimits
): Result.Result<QueuedMessage, SendRefused> {
  const recipientCount = draft.to.length + draft.cc.length

  if (recipientCount === 0) {
    return refuse('Add at least one recipient before sending.')
  }

  if (recipientCount > maxRecipients) {
    return refuse(
      `This message has ${recipientCount} recipients. The limit is ${maxRecipients}. Remove some recipients or send it in two parts.`
    )
  }

  if (limits.attachmentCount > maxAttachments) {
    return refuse(
      `This message has ${limits.attachmentCount} attachments. The limit is ${maxAttachments}. Remove some attachments or send it in two parts.`
    )
  }

  if (limits.sizeInBytes > maxSizeInBytes) {
    const sizeInMebibytes = Math.ceil(limits.sizeInBytes / mebibyte)

    return refuse(
      `This message is ${sizeInMebibytes} MiB. The limit is ${maxSizeInBytes / mebibyte} MiB. Remove an attachment or share a link instead.`
    )
  }

  return Result.succeed({ ...draft, state: 'queued' })
}

export function retryFailed(message: FailedMessage): QueuedMessage {
  return {
    cc: message.cc,
    from: message.from,
    id: message.id,
    mailbox: message.mailbox,
    state: 'queued',
    subject: message.subject,
    text: message.text,
    threadId: message.threadId,
    to: message.to
  }
}

// The size of a message as it is sent: attachments go out base64-encoded,
// which turns every 3 bytes into 4. The send limit applies to this size.
export function sentSizeInBytes(
  textBytes: number,
  attachmentSizes: readonly number[]
): number {
  return attachmentSizes.reduce(
    (total, size) => total + Math.ceil((size * 4) / 3),
    textBytes
  )
}

function refuse(message: string): Result.Result<never, SendRefused> {
  return Result.fail(new SendRefused({ message }))
}
