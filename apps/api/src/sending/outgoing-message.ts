import type { MessageContent } from '@mailbox/core'

import type { OutgoingRow } from '../database/sending-queries'
import { dailyLimitReason, rateLimitReason } from './mail-sender'

export const dailyLimitMessage =
  "Cloudflare's daily sending limit for this account is reached. The message is saved under Failed. Retry tomorrow, or ask Cloudflare to raise the limit."
export const rateLimitMessage =
  'Cloudflare is limiting how fast this account can send. The message is saved under Failed. Wait a minute and retry.'

export const possibleDuplicateMessage =
  'This message may already have been sent. Check with the recipient, then confirm to send it again.'

// The id with its angle brackets, the way every stored id has them.
export function withBrackets(id: string): string {
  const trimmed = id.trim()

  return trimmed.startsWith('<') && trimmed.endsWith('>')
    ? trimmed
    : `<${trimmed}>`
}

// For text that goes into a header (a subject, a name): control characters,
// CR and LF included, become spaces, so nothing typed or received can start a
// new header line. Runs of spaces collapse into one.
export function cleanLine(value: string): string {
  return value.replaceAll(/\p{Cc}/gu, ' ').replaceAll(/ {2,}/g, ' ').trim()
}

export function replySubject(subject: string): string {
  const clean = cleanLine(subject)

  if (clean === '') {
    return 'Re: (no subject)'
  }

  return /^re:/i.test(clean) ? clean : `Re: ${clean}`
}

export function textBytes(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

// "sam@lee.co", or "sam@lee.co and 2 more".
function recipientLabel(row: OutgoingRow): string {
  const everyone = [...row.to, ...row.cc]
  const others = everyone.length - 1

  return others <= 0
    ? (everyone[0] ?? 'the recipient')
    : `${everyone[0]} and ${others} more`
}

// What to tell the person about a message that failed. Null for the others.
export function failureNotice(row: OutgoingRow): string | null {
  if (row.state !== 'failed') {
    return null
  }

  if (row.isOutcomeUncertain) {
    return `We could not confirm that the message to ${recipientLabel(row)} was sent. Check with the recipient before sending it again.`
  }

  const reason = row.failureReason ?? 'the reason is unknown'

  if (reason === dailyLimitReason) {
    return dailyLimitMessage
  }

  if (reason === rateLimitReason) {
    return rateLimitMessage
  }

  return `The message to ${recipientLabel(row)} was not sent: ${reason}. It is saved under Failed. Open it and choose Retry.`
}

export function toResponse(row: OutgoingRow) {
  return {
    attachments: row.attachments.map((attachment) => ({
      contentType: attachment.contentType,
      filename: attachment.filename,
      id: attachment.id,
      sizeInBytes: attachment.sizeInBytes
    })),
    cc: row.cc,
    createdAt: row.createdAt,
    failureReason: row.failureReason,
    from: row.from,
    id: row.id,
    isOutcomeUncertain: row.isOutcomeUncertain,
    message: failureNotice(row),
    rfcMessageId: row.rfcMessageId,
    sentAt: row.sentAt,
    state: row.state,
    subject: row.subject,
    text: row.text,
    threadId: row.threadId,
    to: row.to
  }
}

export function contentOf(row: OutgoingRow): MessageContent {
  return {
    cc: row.cc,
    from: row.from,
    id: row.id,
    mailbox: row.mailbox,
    subject: row.subject,
    text: row.text,
    threadId: row.threadId,
    to: row.to
  }
}
