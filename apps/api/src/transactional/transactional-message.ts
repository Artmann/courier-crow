import { stuckAfterMilliseconds } from '@couriercrow/core'
import type { EmailAddress } from '@couriercrow/core'
import { Effect } from 'effect'

import type { DeliveryProblem } from '../database/delivery-problem-queries'
import type { TransactionalRow } from '../database/transactional-queries'
import { failureNotice } from '../sending/failure-notice'
import { RawMailStore } from '../storage/raw-mail-store'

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

// Both bodies of a message are written within this, together. With the
// provider's 30 seconds it keeps a send well under the client's 90 seconds.
const storeTimeout = '20 seconds'

// Writes the HTML and the text of a message. True when both are kept; a
// failure or running out of time is logged and gives false, and the send
// then counts as refused: nothing went out.
export function storeBodies(
  from: EmailAddress,
  id: string,
  content: { html: string; text: string }
): Effect.Effect<boolean, never, RawMailStore> {
  return Effect.gen(function* () {
    const store = yield* RawMailStore
    const keys = bodyKeys(from, id)
    const encoder = new TextEncoder()

    return yield* Effect.all(
      [
        store.put(keys.html, encoder.encode(content.html)),
        store.put(keys.text, encoder.encode(content.text))
      ],
      { concurrency: 2 }
    ).pipe(
      Effect.timeoutOrElse({
        duration: storeTimeout,
        orElse: () =>
          Effect.fail(new Error('the bodies were not written within 20 seconds'))
      }),
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logError('Could not store the bodies of a message', error).pipe(
          Effect.as(false)
        )
      )
    )
  })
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

export function toMessageResponse(
  row: TransactionalRow,
  // By provider message id.
  deliveryProblems: ReadonlyMap<string, readonly DeliveryProblem[]>
) {
  return {
    createdAt: row.createdAt,
    deliveryProblems: deliveryProblems.get(row.providerMessageId ?? '') ?? [],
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
