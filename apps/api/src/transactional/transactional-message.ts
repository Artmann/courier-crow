import { stuckAfterMilliseconds } from '@mailbox/core'
import type { EmailAddress } from '@mailbox/core'
import { Effect } from 'effect'

import type { TransactionalRow } from '../database/transactional-queries'
import { failureNotice } from '../sending/failure-notice'

export const stuckReason = 'the send did not finish'

// What an app sends, checked and cleaned.
export interface TransactionalContent {
  from: EmailAddress
  html: string
  idempotencyKey: string
  replyTo: EmailAddress | null
  subject: string
  templateName: string
  text: string
  to: EmailAddress
}

// Where the HTML and the text of a message are kept: under the domain of its
// sender, never under a mailbox's prefix, so purging a mailbox does not touch
// them.
export function bodyKeys(from: EmailAddress, id: string) {
  const domain = from.slice(from.lastIndexOf('@') + 1)

  return {
    html: `transactional/${domain}/${id}.html`,
    text: `transactional/${domain}/${id}.txt`
  }
}

// SHA-256 over everything that makes the message, so a key used again for a
// different message is caught.
export function contentHash(
  content: TransactionalContent
): Effect.Effect<string> {
  const data = new TextEncoder().encode(
    JSON.stringify([
      content.from,
      content.to,
      content.replyTo,
      content.subject,
      content.html,
      content.text,
      content.templateName
    ])
  )

  return Effect.promise(() => crypto.subtle.digest('SHA-256', data)).pipe(
    Effect.map((digest) =>
      [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('')
    )
  )
}

export function isStuck(row: TransactionalRow, now: number): boolean {
  const queuedAt = Date.parse(row.queuedAt)

  return (
    row.state === 'queued' &&
    !Number.isNaN(queuedAt) &&
    now - queuedAt > stuckAfterMilliseconds
  )
}

// The row as it is to be read: a row queued for more than 5 minutes has a
// send that never finished. It counts as failed, and as possibly sent.
export function readRow(row: TransactionalRow, now: number): TransactionalRow {
  return isStuck(row, now)
    ? {
        ...row,
        failureReason: stuckReason,
        isOutcomeUncertain: true,
        state: 'failed'
      }
    : row
}

export function noticeOf(row: TransactionalRow): string | null {
  return failureNotice(
    {
      cc: [],
      failureReason: row.failureReason,
      isOutcomeUncertain: row.isOutcomeUncertain,
      state: row.state,
      to: [row.to]
    },
    'app'
  )
}

export function toSendResult(row: TransactionalRow) {
  return {
    id: row.id,
    isOutcomeUncertain: row.isOutcomeUncertain,
    notice: noticeOf(row),
    state: row.state
  }
}

export function toMessageResponse(row: TransactionalRow) {
  return {
    createdAt: row.createdAt,
    failureReason: row.failureReason,
    from: row.from,
    id: row.id,
    idempotencyKey: row.idempotencyKey,
    isOutcomeUncertain: row.isOutcomeUncertain,
    notice: noticeOf(row),
    replyTo: row.replyTo,
    sentAt: row.sentAt,
    state: row.state,
    subject: row.subject,
    templateName: row.templateName,
    to: row.to
  }
}
