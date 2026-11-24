import { Result, Schema, type Brand } from 'effect'

import type { EmailAddress } from './addresses'
import { encodedSizeInBytes, sendLimits, tooLargeMessage } from './mail-rules'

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

  if (recipientCount > sendLimits.recipientCount) {
    return refuse(
      `This message has ${recipientCount} recipients. The limit is ${sendLimits.recipientCount}. Remove some recipients or send it in two parts.`
    )
  }

  if (limits.attachmentCount > sendLimits.attachmentCount) {
    return refuse(
      `This message has ${limits.attachmentCount} attachments. The limit is ${sendLimits.attachmentCount}. Remove some attachments or send it in two parts.`
    )
  }

  if (limits.sizeInBytes > sendLimits.sizeInBytes) {
    return refuse(tooLargeMessage(limits.sizeInBytes))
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
    (total, size) => total + encodedSizeInBytes(size),
    textBytes
  )
}

function refuse(message: string): Result.Result<never, SendRefused> {
  return Result.fail(new SendRefused({ message }))
}
