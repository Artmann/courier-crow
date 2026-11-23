import type { MessageContent } from '@mailbox/core'

import type { OutgoingRow } from '../database/sending-queries'
import { failureNotice } from './failure-notice'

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
