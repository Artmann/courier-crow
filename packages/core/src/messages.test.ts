import { Result, Schema } from 'effect'
import { describe, expect, test } from 'bun:test'

import { EmailAddress } from './addresses'
import {
  markFailed,
  markSent,
  queueDraft,
  retryFailed,
  SendRefused,
  sentSizeInBytes,
  type Draft,
  type MessageId,
  type ThreadId
} from './messages'

const smallLimits = { attachmentCount: 0, sizeInBytes: 1024 }
const mebibyte = 1024 * 1024
const emailAddress = Schema.decodeUnknownSync(EmailAddress)

function draftWithRecipients(count: number): Draft {
  const to = Array.from({ length: count }, (_, index) =>
    emailAddress(`person${index}@example.com`)
  )

  return {
    cc: [],
    from: { address: emailAddress('hello@acme.dev'), name: 'Acme' },
    id: 'message-1' as MessageId,
    mailbox: emailAddress('hello@acme.dev'),
    state: 'draft',
    subject: 'Hello',
    text: 'Hi there',
    threadId: 'thread-1' as ThreadId,
    to
  }
}

function refused(message: string) {
  return Result.fail(new SendRefused({ message }))
}

describe('queueDraft', () => {
  test('queues a valid draft', () => {
    const draft = draftWithRecipients(1)

    expect(queueDraft(draft, smallLimits)).toEqual(
      Result.succeed({ ...draft, state: 'queued' })
    )
  })

  test('allows 50 recipients, counting to and cc', () => {
    const draft = draftWithRecipients(40)
    const withCopies = {
      ...draft,
      cc: Array.from({ length: 10 }, (_, index) =>
        emailAddress(`copy${index}@example.com`)
      )
    }

    expect(Result.isSuccess(queueDraft(withCopies, smallLimits))).toBe(true)
  })

  test('refuses 62 recipients', () => {
    expect(queueDraft(draftWithRecipients(62), smallLimits)).toEqual(
      refused(
        'This message has 62 recipients. The limit is 50. Remove some recipients or send it in two parts.'
      )
    )
  })

  test('refuses recipients that are split between to and cc', () => {
    const draft = draftWithRecipients(30)
    const withCopies = {
      ...draft,
      cc: Array.from({ length: 21 }, (_, index) =>
        emailAddress(`copy${index}@example.com`)
      )
    }

    expect(queueDraft(withCopies, smallLimits)).toEqual(
      refused(
        'This message has 51 recipients. The limit is 50. Remove some recipients or send it in two parts.'
      )
    )
  })

  test('refuses a 31 MiB message', () => {
    expect(
      queueDraft(draftWithRecipients(1), {
        attachmentCount: 0,
        sizeInBytes: 31 * mebibyte
      })
    ).toEqual(
      refused(
        'This message is 31 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'
      )
    )
  })

  test('allows a message of exactly 25 MiB', () => {
    expect(
      Result.isSuccess(
        queueDraft(draftWithRecipients(1), {
          attachmentCount: 0,
          sizeInBytes: 25 * mebibyte
        })
      )
    ).toBe(true)
  })

  test('counts attachments at their encoded size, so 18.75 MiB of files is the most', () => {
    // Base64 turns 3 bytes into 4: 19 660 800 bytes are sent as 25 MiB.
    const largest = (25 * mebibyte * 3) / 4

    expect(sentSizeInBytes(0, [largest])).toEqual(25 * mebibyte)
    expect(sentSizeInBytes(0, [largest + 1])).toEqual(25 * mebibyte + 2)
    expect(sentSizeInBytes(10, [1, 2, 3])).toEqual(10 + 2 + 3 + 4)
    expect(
      Result.isSuccess(
        queueDraft(draftWithRecipients(1), {
          attachmentCount: 1,
          sizeInBytes: sentSizeInBytes(0, [largest])
        })
      )
    ).toBe(true)
    expect(
      queueDraft(draftWithRecipients(1), {
        attachmentCount: 1,
        sizeInBytes: sentSizeInBytes(0, [largest + 1])
      })
    ).toEqual(
      refused(
        'This message is 26 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'
      )
    )
  })

  test('rounds the size in the message to whole MiB', () => {
    expect(
      queueDraft(draftWithRecipients(1), {
        attachmentCount: 0,
        sizeInBytes: 25 * mebibyte + 1
      })
    ).toEqual(
      refused(
        'This message is 26 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'
      )
    )
  })

  test('refuses 33 attachments', () => {
    expect(
      queueDraft(draftWithRecipients(1), {
        attachmentCount: 33,
        sizeInBytes: 1024
      })
    ).toEqual(
      refused(
        'This message has 33 attachments. The limit is 32. Remove some attachments or send it in two parts.'
      )
    )
  })

  test('refuses a draft with no recipients', () => {
    expect(queueDraft(draftWithRecipients(0), smallLimits)).toEqual(
      refused('Add at least one recipient before sending.')
    )
  })

  test('checks recipients before attachments and size', () => {
    expect(
      queueDraft(draftWithRecipients(0), {
        attachmentCount: 33,
        sizeInBytes: 31 * mebibyte
      })
    ).toEqual(refused('Add at least one recipient before sending.'))
  })
})

describe('message states', () => {
  test('a queued message becomes sent, a sent message can fail, a failed message can be retried', () => {
    const draft = draftWithRecipients(1)
    const queued = { ...draft, state: 'queued' as const }
    const sentAt = new Date('2026-11-23T10:00:00Z')

    const sent = markSent(queued, 'provider-1', sentAt)

    expect(sent).toEqual({
      ...draft,
      providerMessageId: 'provider-1',
      sentAt,
      state: 'sent'
    })

    const failed = markFailed(sent, 'Mailbox is full')

    expect(failed).toEqual({
      ...draft,
      reason: 'Mailbox is full',
      state: 'failed'
    })
    expect(retryFailed(failed)).toEqual(queued)
  })

  test('a queued message can fail', () => {
    const draft = draftWithRecipients(1)
    const queued = { ...draft, state: 'queued' as const }

    expect(markFailed(queued, 'Provider is down')).toEqual({
      ...draft,
      reason: 'Provider is down',
      state: 'failed'
    })
  })
})
