import { expect, test } from 'bun:test'
import { DomainName, EmailAddress } from '@couriercrow/core'
import type {
  Message,
  MessageId,
  ReceivedMessage,
  ThreadId
} from '@couriercrow/core'
import { Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { TestClock } from 'effect/testing'

import { DirectoryRepository } from './directory-repository'
import {
  runBeforeStatement,
  seedExampleDirectory,
  TestDatabase
} from './test-database'
import type { StatementCounter } from './test-database'
import { ThreadInOtherMailbox, ThreadRepository } from './thread-repository'
import type {
  StoredMessage,
  StoredMessageDetails,
  ThreadSummary
} from './thread-repository'

const layer = Layer.mergeAll(
  DirectoryRepository.layer,
  ThreadRepository.layer
).pipe(Layer.provideMerge(TestDatabase))

const decodeDomain = Schema.decodeUnknownSync(DomainName)
const decodeEmail = Schema.decodeUnknownSync(EmailAddress)
const acme = decodeDomain('acme.dev')
const billing = decodeEmail('billing@acme.dev')
const chris = decodeEmail('chris@example.com')
const hello = decodeEmail('hello@acme.dev')
const stripe = decodeEmail('support@stripe.com')

function run<Value, Failure>(
  program: Effect.Effect<
    Value,
    Failure,
    DirectoryRepository | SqlClient | StatementCounter | ThreadRepository
  >
): Promise<Value> {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* seedExampleDirectory

        return yield* program
      }).pipe(Effect.provide(layer))
    ) as Effect.Effect<Value, Failure, never>
  )
}

function details(
  overrides: Partial<StoredMessageDetails> = {}
): StoredMessageDetails {
  return {
    attachments: [],
    authentication: null,
    createdBy: null,
    inReplyTo: null,
    rawKey: null,
    references: [],
    rfcMessageId: null,
    ...overrides
  }
}

function minutesPast(number: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, number)).toISOString()
}

function received(
  number: number,
  overrides: Partial<{
    html: string | null
    mailbox: typeof hello
    subject: string
    text: string
    threadId: string
  }> = {}
): ReceivedMessage {
  return {
    cc: [],
    from: { address: stripe, name: 'Stripe' },
    html: overrides.html ?? null,
    id: `message-${number}` as MessageId,
    isParsed: true,
    mailbox: overrides.mailbox ?? hello,
    receivedAt: new Date(Date.UTC(2026, 0, 1, 0, number)),
    state: 'received',
    subject: overrides.subject ?? `Subject ${number}`,
    text: overrides.text ?? `Text ${number}`,
    threadId: (overrides.threadId ?? `thread-${number}`) as ThreadId,
    to: [overrides.mailbox ?? hello]
  }
}

function draft(): Message {
  return {
    cc: [],
    from: { address: hello, name: null },
    id: 'draft-1' as MessageId,
    mailbox: hello,
    state: 'draft',
    subject: 'Hello',
    text: 'Hi',
    threadId: 'thread-draft' as ThreadId,
    to: [stripe]
  }
}

function summary(number: number): ThreadSummary {
  return {
    hasAttachments: false,
    id: `thread-${number}` as ThreadId,
    isArchived: false,
    isRead: false,
    lastMessageAt: minutesPast(number),
    mailbox: hello,
    messageCount: 1,
    participants: ['Stripe'],
    subject: `Subject ${number}`
  }
}

function storedMessage(number: number): StoredMessage {
  return {
    attachments: [],
    authentication: null,
    automatic: null,
    cc: [],
    createdAt: minutesPast(number),
    failureReason: null,
    from: { address: stripe, name: 'Stripe' },
    html: null,
    id: `message-${number}` as MessageId,
    isOutcomeUncertain: false,
    isParsed: true,
    isTruncated: false,
    providerMessageId: null,
    queuedAt: null,
    replyTo: [],
    rfcMessageId: null,
    sentAt: null,
    state: 'received',
    subject: `Subject ${number}`,
    text: `Text ${number}`,
    to: [hello]
  }
}

const openQuery = {
  cursor: null,
  filter: 'open' as const,
  mailboxes: [hello],
  search: null
}

const attachment = {
  contentType: 'text/plain',
  filename: 'a.txt',
  id: 'attachment-1',
  sizeInBytes: 1,
  storageKey: 'attachments/hello@acme.dev/1'
}

test('saving the same Message-ID twice stores once and reports a duplicate', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient
      const extra = details({ rfcMessageId: '<one@stripe.com>' })

      const first = yield* repository.saveMessage(received(1), extra)
      const second = yield* repository.saveMessage(received(2), extra)
      const rows = yield* sql<{ id: string }>`SELECT id FROM messages`
      const threads = yield* sql<{ id: string }>`SELECT id FROM threads`

      return { first, rows, second, threads }
    })
  )

  expect<unknown>(result).toEqual({
    first: 'stored',
    rows: [{ id: 'message-1' }],
    second: 'duplicate',
    threads: [{ id: 'thread-1' }]
  })
})

test('losing a race for the same mail is a duplicate and leaves the first thread as it was', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient
      const snapshot = Effect.all({
        attachments: sql<Record<string, unknown>>`SELECT * FROM attachments`,
        messages: sql<Record<string, unknown>>`SELECT id, thread_id FROM messages`,
        parties: sql<Record<string, unknown>>`SELECT * FROM message_parties`,
        threads: sql<Record<string, unknown>>`SELECT * FROM threads`
      })

      // The other save has finished its message row, but the thread flags are
      // as it left them. The trigger plays the other save: it writes its
      // message right after this save has made its thread, which is after
      // this save looked for a duplicate and before it writes its message.
      yield* sql`
        INSERT INTO threads (
          id, mailbox_address, subject, last_message_at, is_read, is_archived
        ) VALUES ('thread-first', 'hello@acme.dev', 'First', '2026-01-01T00:00:00.000Z', 1, 0)
      `
      yield* sql`
        CREATE TRIGGER other_save AFTER INSERT ON threads WHEN new.id = 'thread-1'
        BEGIN
          INSERT INTO messages (
            id, thread_id, mailbox_address, state, rfc_message_id, from_address,
            to_json, cc_json, subject, text, created_at, thread_updated
          ) VALUES (
            'message-first', 'thread-first', 'hello@acme.dev', 'received',
            '<one@stripe.com>', 'support@stripe.com', '[]', '[]', 'First', 'First',
            '2026-01-01T00:00:00.000Z', 1
          );
        END
      `
      // Records the party rows this save wrote before it lost the race.
      yield* sql`CREATE TABLE parties_seen (message_id TEXT, address TEXT)`
      yield* sql`
        CREATE TRIGGER party_written AFTER INSERT ON message_parties
        BEGIN
          INSERT INTO parties_seen VALUES (new.message_id, new.address);
        END
      `
      const before = yield* snapshot

      const outcome = yield* repository.saveMessage(
        received(1),
        details({
          attachments: [attachment],
          rfcMessageId: '<one@stripe.com>'
        })
      )
      const after = yield* snapshot

      return {
        after,
        before,
        outcome,
        partiesWritten: yield* sql`SELECT message_id, address FROM parties_seen`
      }
    })
  )

  expect<unknown>(result.outcome).toEqual('duplicate')
  expect<unknown>(result.partiesWritten).toEqual([
    { address: 'support@stripe.com', message_id: 'message-1' }
  ])
  expect<unknown>(result.after).toEqual({
    attachments: [],
    messages: [{ id: 'message-first', thread_id: 'thread-first' }],
    parties: [],
    threads: result.before.threads
  })
})

test('a duplicate delivery finishes the thread update of a save that died after its message row', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient
      const extra = details({ rfcMessageId: '<two@stripe.com>' })
      const id = 'thread-1' as ThreadId
      const flags = Effect.map(
        repository.findThread(id),
        Option.map(({ isArchived, isRead }) => ({ isArchived, isRead }))
      )

      yield* repository.saveMessage(received(1), details())
      yield* repository.setFlags(id, { isArchived: true, isRead: true })
      const threadRow = sql<{ last_message_at: string }>`
        SELECT last_message_at FROM threads WHERE id = 'thread-1'
      `

      // The winner writes its message row, then the thread update fails.
      yield* sql`
        CREATE TRIGGER stop_thread_update BEFORE UPDATE ON threads
        BEGIN SELECT RAISE(ABORT, 'stopped'); END
      `
      const died = yield* Effect.flip(
        repository.saveMessage(received(2, { threadId: 'thread-1' }), extra)
      )
      yield* sql`DROP TRIGGER stop_thread_update`
      const stale = { flags: yield* flags, lastMessageAt: yield* threadRow }

      const retried = yield* repository.saveMessage(
        received(3, { threadId: 'thread-1' }),
        extra
      )
      const repaired = { flags: yield* flags, lastMessageAt: yield* threadRow }

      // The reader archives the thread again; a third delivery leaves it.
      yield* repository.setFlags(id, { isArchived: true, isRead: true })
      const third = yield* repository.saveMessage(
        received(4, { threadId: 'thread-1' }),
        extra
      )

      return {
        died: died._tag,
        final: { flags: yield* flags, lastMessageAt: yield* threadRow },
        messages: yield* sql<{ id: string; thread_updated: number }>`
          SELECT id, thread_updated FROM messages ORDER BY sequence
        `,
        repaired,
        retried,
        stale,
        third
      }
    })
  )

  expect<unknown>(result).toEqual({
    died: 'SqlError',
    final: {
      flags: Option.some({ isArchived: true, isRead: true }),
      lastMessageAt: [{ last_message_at: minutesPast(2) }]
    },
    messages: [
      { id: 'message-1', thread_updated: 1 },
      { id: 'message-2', thread_updated: 1 }
    ],
    repaired: {
      flags: Option.some({ isArchived: false, isRead: false }),
      lastMessageAt: [{ last_message_at: minutesPast(2) }]
    },
    retried: 'duplicate',
    stale: {
      flags: Option.some({ isArchived: true, isRead: true }),
      lastMessageAt: [{ last_message_at: minutesPast(1) }]
    },
    third: 'duplicate'
  })
})

test('the same Message-ID in another mailbox is not a duplicate', async () => {
  const results = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const extra = details({ rfcMessageId: '<one@stripe.com>' })

      return [
        yield* repository.saveMessage(received(1), extra),
        yield* repository.saveMessage(received(2, { mailbox: billing }), extra)
      ]
    })
  )

  expect<unknown>(results).toEqual(['stored', 'stored'])
})

test('messages without a Message-ID are never duplicates', async () => {
  const results = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository

      return [
        yield* repository.saveMessage(received(1), details()),
        yield* repository.saveMessage(received(2), details())
      ]
    })
  )

  expect<unknown>(results).toEqual(['stored', 'stored'])
})

test('saving the same message id again updates it', async () => {
  const thread = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const queued: Message = { ...draft(), state: 'queued' }

      yield* repository.saveMessage(draft(), details({ createdBy: chris }))
      yield* repository.saveMessage(queued, details({ createdBy: chris }))

      return yield* repository.findThread('thread-draft' as ThreadId)
    }).pipe(Effect.provide(TestClock.layer()))
  )

  expect<unknown>(thread).toEqual(
    Option.some({
      id: 'thread-draft',
      isArchived: false,
      isRead: true,
      mailbox: hello,
      messages: [
        {
          attachments: [],
          authentication: null,
          automatic: null,
          cc: [],
          createdAt: '1970-01-01T00:00:00.000Z',
          failureReason: null,
          from: { address: hello, name: null },
          html: null,
          id: 'draft-1',
          isOutcomeUncertain: false,
          isParsed: true,
          isTruncated: false,
          providerMessageId: null,
          queuedAt: null,
          replyTo: [],
          rfcMessageId: null,
          sentAt: null,
          state: 'queued',
          subject: 'Hello',
          text: 'Hi',
          to: [stripe]
        }
      ],
      subject: 'Hello'
    })
  )
})

test('created_at of an outgoing message comes from the clock', async () => {
  const thread = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository

      yield* TestClock.setTime(Date.UTC(2026, 5, 1, 12))
      yield* repository.saveMessage(draft(), details({ createdBy: chris }))

      return yield* repository.findThread('thread-draft' as ThreadId)
    }).pipe(Effect.provide(TestClock.layer()))
  )

  expect<unknown>(
    Option.map(thread, (found) =>
      found.messages.map((message) => message.createdAt)
    )
  ).toEqual(Option.some(['2026-06-01T12:00:00.000Z']))
})

test('a received message creates an unread thread and stores everything', async () => {
  const thread = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const message: ReceivedMessage = {
        ...received(1),
        html: '<p>Text 1</p>',
        isParsed: false
      }

      yield* repository.saveMessage(
        message,
        details({
          attachments: [
            {
              contentType: 'application/pdf',
              filename: 'invoice.pdf',
              id: 'attachment-1',
              sizeInBytes: 12,
              storageKey: 'attachments/hello@acme.dev/1'
            }
          ],
          authentication: { dkim: 'pass', dmarc: 'pass', spf: 'fail' },
          rawKey: 'raw/hello@acme.dev/1',
          rfcMessageId: '<one@stripe.com>'
        })
      )

      return yield* repository.findThread('thread-1' as ThreadId)
    })
  )

  expect<unknown>(thread).toEqual(
    Option.some({
      id: 'thread-1',
      isArchived: false,
      isRead: false,
      mailbox: hello,
      messages: [
        {
          ...storedMessage(1),
          attachments: [
            {
              contentType: 'application/pdf',
              filename: 'invoice.pdf',
              id: 'attachment-1',
              sizeInBytes: 12
            }
          ],
          authentication: { dkim: 'pass', dmarc: 'pass', spf: 'fail' },
          html: '<p>Text 1</p>',
          isParsed: false,
          rfcMessageId: '<one@stripe.com>'
        }
      ],
      subject: 'Subject 1'
    })
  )
})

test('a received message reopens an archived, read thread', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const id = 'thread-1' as ThreadId
      const flags = (found: Option.Option<{ isArchived: boolean; isRead: boolean }>) =>
        Option.map(found, ({ isArchived, isRead }) => ({ isArchived, isRead }))

      yield* repository.saveMessage(received(1), details())
      yield* repository.setFlags(id, { isArchived: true, isRead: true })
      const flagged = flags(yield* repository.findThread(id))
      yield* repository.saveMessage(
        received(2, { threadId: 'thread-1' }),
        details()
      )
      const reopened = yield* repository.findThread(id)

      return {
        flagged,
        reopened: flags(reopened),
        subjects: Option.map(reopened, (found) =>
          found.messages.map((message) => message.id)
        )
      }
    })
  )

  expect<unknown>(result).toEqual({
    flagged: Option.some({ isArchived: true, isRead: true }),
    reopened: Option.some({ isArchived: false, isRead: false }),
    subjects: Option.some(['message-1', 'message-2'])
  })
})

test('a message that failed to send reopens an archived, read thread', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const id = 'thread-1' as ThreadId
      const flags = (found: Option.Option<{ isArchived: boolean; isRead: boolean }>) =>
        Option.map(found, ({ isArchived, isRead }) => ({ isArchived, isRead }))

      yield* repository.saveMessage(received(1), details())
      yield* repository.setFlags(id, { isArchived: true, isRead: true })
      yield* repository.saveMessage(
        {
          cc: [],
          from: { address: hello, name: 'Chris' },
          id: 'message-2' as MessageId,
          mailbox: hello,
          reason: 'mailbox full',
          state: 'failed',
          subject: 'Re: Subject 1',
          text: 'Hi',
          threadId: id,
          to: [stripe]
        },
        details()
      )

      return flags(yield* repository.findThread(id))
    })
  )

  expect<unknown>(result).toEqual(
    Option.some({ isArchived: false, isRead: false })
  )
})

test('a draft does not move or reopen its thread; a new draft gets a thread of its own', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const id = 'thread-1' as ThreadId

      yield* repository.saveMessage(received(1), details())
      yield* repository.saveMessage(received(2), details())
      yield* repository.setFlags(id, { isRead: true })
      yield* repository.saveMessage({ ...draft(), threadId: id }, details())
      yield* repository.setFlags('thread-2' as ThreadId, { isArchived: true })
      yield* repository.saveMessage(
        { ...draft(), id: 'draft-2' as MessageId, threadId: 'thread-2' as ThreadId },
        details()
      )
      yield* repository.saveMessage(
        { ...draft(), id: 'draft-3' as MessageId },
        details()
      )

      const open = yield* repository.listThreads(openQuery)
      const archived = yield* repository.listThreads({
        ...openQuery,
        filter: 'archived'
      })

      return [...open.threads, ...archived.threads].map((thread) => ({
        id: thread.id,
        isRead: thread.isRead,
        lastMessageAt: thread.lastMessageAt,
        participants: thread.participants
      }))
    })
  )

  expect(result.slice(1)).toEqual([
    {
      id: 'thread-1' as ThreadId,
      isRead: true,
      lastMessageAt: minutesPast(1),
      participants: ['Stripe']
    },
    {
      id: 'thread-2' as ThreadId,
      isRead: false,
      lastMessageAt: minutesPast(2),
      participants: ['Stripe']
    }
  ])
  expect(result[0]?.id).toEqual('thread-draft' as ThreadId)
})

test('setFlags changes only the flags it is given', async () => {
  const thread = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const id = 'thread-1' as ThreadId

      yield* repository.saveMessage(received(1), details())
      yield* repository.setFlags(id, { isRead: true })

      return yield* repository.findThread(id)
    })
  )

  expect<unknown>(
    Option.map(thread, ({ isArchived, isRead }) => ({ isArchived, isRead }))
  ).toEqual(Option.some({ isArchived: false, isRead: true }))
})

test('findThreadByRfcIds returns the thread of the first candidate that matches', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository

      yield* repository.saveMessage(
        received(1),
        details({ rfcMessageId: '<a@stripe.com>' })
      )
      yield* repository.saveMessage(
        received(2),
        details({ rfcMessageId: '<b@stripe.com>' })
      )

      return {
        first: yield* repository.findThreadByRfcIds(hello, [
          '<missing@stripe.com>',
          '<b@stripe.com>',
          '<a@stripe.com>'
        ]),
        none: yield* repository.findThreadByRfcIds(hello, ['<missing@x.com>']),
        otherMailbox: yield* repository.findThreadByRfcIds(billing, [
          '<a@stripe.com>'
        ])
      }
    })
  )

  expect<unknown>(result).toEqual({
    first: Option.some('thread-2'),
    none: Option.none(),
    otherMailbox: Option.none()
  })
})

test('findThreadByRfcIds looks at the first 50 candidates', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository

      yield* repository.saveMessage(
        received(1),
        details({ rfcMessageId: '<id-3@stripe.com>' })
      )
      yield* repository.saveMessage(
        received(2),
        details({ rfcMessageId: '<id-100@stripe.com>' })
      )

      const ids = [...Array(120).keys()].map(
        (index) => `<id-${index + 1}@stripe.com>`
      )

      return {
        early: yield* repository.findThreadByRfcIds(hello, ids),
        late: yield* repository.findThreadByRfcIds(hello, ids.slice(3))
      }
    })
  )

  expect<unknown>(result).toEqual({
    early: Option.some('thread-1'),
    late: Option.none()
  })
})

test('listThreads pages 50 at a time, newest first', async () => {
  const pages = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository

      for (let number = 1; number <= 55; number += 1) {
        yield* repository.saveMessage(received(number), details())
      }

      const first = yield* repository.listThreads(openQuery)
      const second = yield* repository.listThreads({
        ...openQuery,
        cursor: first.nextCursor
      })

      return { first, second }
    })
  )

  const newestFirst = [...Array(55).keys()].map((index) => 55 - index)

  expect<unknown>(pages.first.threads).toEqual(
    newestFirst.slice(0, 50).map((number) => summary(number))
  )
  expect<unknown>(typeof pages.first.nextCursor).toEqual('string')
  expect<unknown>(pages.second).toEqual({
    nextCursor: null,
    threads: newestFirst.slice(50).map((number) => summary(number))
  })
})

test('listThreads starts from the top when the cursor is not one it made', async () => {
  const pages = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository

      yield* repository.saveMessage(received(1), details())
      yield* repository.saveMessage(received(2), details())

      return {
        broken: yield* repository.listThreads({
          ...openQuery,
          cursor: 'not-a-cursor'
        }),
        none: yield* repository.listThreads(openQuery)
      }
    })
  )

  expect<unknown>(pages.broken).toEqual(pages.none)
  expect<unknown>(pages.none).toEqual({
    nextCursor: null,
    threads: [summary(2), summary(1)]
  })
})

test('listThreads filters by archived and unread', async () => {
  const lists = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository

      yield* repository.saveMessage(received(1), details())
      yield* repository.saveMessage(received(2), details())
      yield* repository.saveMessage(received(3), details())
      yield* repository.setFlags('thread-1' as ThreadId, { isArchived: true })
      yield* repository.setFlags('thread-2' as ThreadId, { isRead: true })

      return {
        archived: yield* repository.listThreads({
          ...openQuery,
          filter: 'archived'
        }),
        open: yield* repository.listThreads(openQuery),
        unread: yield* repository.listThreads({
          ...openQuery,
          filter: 'unread'
        })
      }
    })
  )

  expect<unknown>(lists).toEqual({
    archived: { nextCursor: null, threads: [{ ...summary(1), isArchived: true }] },
    open: {
      nextCursor: null,
      threads: [summary(3), { ...summary(2), isRead: true }]
    },
    unread: { nextCursor: null, threads: [summary(3)] }
  })
})

test('listThreads searches message text', async () => {
  const page = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository

      yield* repository.saveMessage(
        received(1, { text: 'Your payout is on the way' }),
        details()
      )
      yield* repository.saveMessage(
        received(2, { text: 'Welcome aboard' }),
        details()
      )

      return yield* repository.listThreads({ ...openQuery, search: 'payout' })
    })
  )

  expect<unknown>(page).toEqual({ nextCursor: null, threads: [summary(1)] })
})

test('listThreads takes punctuation and control characters in a search as plain text', async () => {
  const pages = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository

      yield* repository.saveMessage(
        received(1, { text: 'Your payout is on the way' }),
        details()
      )

      const search = (text: string) =>
        repository.listThreads({ ...openQuery, search: text })

      return {
        control: yield* search('pay\u0000out'),
        controlOnly: yield* search('\u0000'),
        operators: yield* search('AND "payout" OR *'),
        quote: yield* search('"'),
        word: yield* search('payout\u0001')
      }
    })
  )

  expect<unknown>(pages).toEqual({
    control: { nextCursor: null, threads: [] },
    controlOnly: { nextCursor: null, threads: [summary(1)] },
    operators: { nextCursor: null, threads: [] },
    quote: { nextCursor: null, threads: [] },
    word: { nextCursor: null, threads: [summary(1)] }
  })
})

test('archived mailboxes keep their threads', async () => {
  const page = await run(
    Effect.gen(function* () {
      const directory = yield* DirectoryRepository
      const repository = yield* ThreadRepository

      yield* repository.saveMessage(received(1), details())
      yield* directory.applyChanges([
        { _tag: 'ArchiveMailbox', address: hello }
      ])

      return yield* repository.listThreads(openQuery)
    })
  )

  expect<unknown>(page).toEqual({ nextCursor: null, threads: [summary(1)] })
})

test('stored addresses that do not match today\'s pattern are read as they were stored', async () => {
  const thread = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient

      yield* repository.saveMessage(received(1), details())
      yield* sql`
        UPDATE messages SET
          from_address = 'kim@localhost',
          to_json = '["hello@acme.dev","odd address@acme.dev"]',
          cc_json = '["a..b@acme.dev"]',
          reply_to_json = '["reply@localhost"]'
        WHERE id = 'message-1'
      `

      return yield* repository.findThread('thread-1' as ThreadId)
    })
  )

  expect<unknown>(
    Option.map(thread, (found) =>
      found.messages.map((message) => [message.from.address, message.to, message.cc, message.replyTo])
    )
  ).toEqual(
    Option.some([
      ['kim@localhost', ['hello@acme.dev', 'odd address@acme.dev'], ['a..b@acme.dev'], ['reply@localhost']]
    ])
  )
})

test('removing a domain leaves its archived mailboxes and their mail', async () => {
  const result = await run(
    Effect.gen(function* () {
      const directory = yield* DirectoryRepository
      const repository = yield* ThreadRepository

      yield* repository.saveMessage(received(1), details())
      yield* directory.applyChanges([
        { _tag: 'ArchiveMailbox', address: hello },
        { _tag: 'RemoveDomain', domain: acme }
      ])

      return {
        state: yield* directory.currentState(),
        threads: yield* repository.listThreads(openQuery)
      }
    })
  )

  expect<unknown>(result).toEqual({
    state: {
      apps: [],
      domains: [],
      mailboxes: [
        {
          address: 'billing@acme.dev',
          domain: 'acme.dev',
          people: ['chris@example.com'],
          state: 'active'
        },
        {
          address: 'hello@acme.dev',
          domain: 'acme.dev',
          people: ['chris@example.com', 'sam@example.com'],
          state: 'archived'
        }
      ],
      people: [
        { email: 'chris@example.com', name: 'Chris' },
        { email: 'sam@example.com', name: 'Sam' }
      ],
      seriesProvider: null
    },
    threads: { nextCursor: null, threads: [summary(1)] }
  })
})

test('a save that fails before the message row leaves nothing visible and can be retried', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient
      const message = received(1)
      const extra = details({
        attachments: [attachment],
        rfcMessageId: '<one@stripe.com>'
      })

      // A missing sender fails the message insert, after the attachments.
      const failure = yield* Effect.flip(
        repository.saveMessage(
          { ...message, from: { address: null as never, name: null } },
          extra
        )
      )
      const afterFailure = {
        attachments: yield* sql<{ id: string }>`SELECT id FROM attachments`,
        found: yield* repository.findThread(message.threadId),
        listed: yield* repository.listThreads(openQuery)
      }

      const retried = yield* repository.saveMessage(message, extra)

      return {
        afterFailure,
        attachments: yield* sql<{ id: string; mailbox_address: string }>`
          SELECT id, mailbox_address FROM attachments
        `,
        failed: failure._tag,
        listed: yield* repository.listThreads(openQuery),
        messages: yield* sql<{ id: string }>`SELECT id FROM messages`,
        retried
      }
    })
  )

  expect<unknown>(result).toEqual({
    afterFailure: {
      attachments: [{ id: 'attachment-1' }],
      found: Option.none(),
      listed: { nextCursor: null, threads: [] }
    },
    attachments: [{ id: 'attachment-1', mailbox_address: 'hello@acme.dev' }],
    failed: 'SqlError',
    listed: { nextCursor: null, threads: [{ ...summary(1), hasAttachments: true }] },
    messages: [{ id: 'message-1' }],
    retried: 'stored'
  })
})

test('a draft that becomes sent leaves one row and one set of attachments', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient
      const extra = details({ attachments: [attachment], createdBy: chris })

      yield* repository.saveMessage(draft(), extra)
      yield* repository.saveMessage(
        {
          ...draft(),
          providerMessageId: 'provider-1',
          sentAt: new Date(Date.UTC(2026, 0, 2)),
          state: 'sent'
        },
        extra
      )

      return {
        attachments: yield* sql<{ id: string }>`SELECT id FROM attachments`,
        messages: yield* sql<{ id: string; sent_at: string; state: string }>`
          SELECT id, state, sent_at FROM messages
        `
      }
    })
  )

  expect<unknown>(result).toEqual({
    attachments: [{ id: 'attachment-1' }],
    messages: [
      { id: 'draft-1', sent_at: '2026-01-02T00:00:00.000Z', state: 'sent' }
    ]
  })
})

test('a send save whose claim is taken over before its message row writes nothing', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient

      yield* repository.saveMessage(
        draft(),
        details({ attachments: [attachment], createdBy: chris })
      )
      yield* sql`UPDATE messages SET state = 'queued', queued_at = 'claim-a' WHERE id = 'draft-1'`
      // A give-up and a retry land after this attempt checked its claim:
      // the first write of the save (the thread) is the moment.
      yield* sql.unsafe(`
        CREATE TRIGGER later_claim BEFORE INSERT ON threads BEGIN
          UPDATE messages SET queued_at = 'claim-b' WHERE id = 'draft-1';
        END
      `)

      const saved = yield* repository.saveMessage(
        {
          ...draft(),
          providerMessageId: 'provider-1',
          sentAt: new Date(Date.UTC(2026, 0, 2)),
          state: 'sent',
          to: [chris]
        },
        details({
          attachments: [{ ...attachment, id: 'attachment-2' }],
          claimedAt: 'claim-a',
          createdBy: chris
        })
      )

      return {
        attachments: yield* sql<{ id: string }>`SELECT id FROM attachments`,
        messages: yield* sql<{ queued_at: string; state: string }>`
          SELECT state, queued_at FROM messages
        `,
        parties: yield* sql<{ address: string }>`SELECT address FROM message_parties`,
        saved
      }
    })
  )

  expect<unknown>(result).toEqual({
    attachments: [{ id: 'attachment-1' }],
    messages: [{ queued_at: 'claim-b', state: 'queued' }],
    parties: [{ address: 'support@stripe.com' }],
    saved: 'stale'
  })
})

test('an attachment id that belongs to another message fails loudly', async () => {
  const error = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository

      yield* repository.saveMessage(
        received(1),
        details({ attachments: [attachment] })
      )

      return yield* Effect.flip(
        repository.saveMessage(
          received(2),
          details({ attachments: [attachment] })
        )
      )
    })
  )

  expect<unknown>(error._tag).toEqual('SqlError')
})

test('saving a received message twice gives the same thread row', async () => {
  const rows = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient
      const read = sql<Record<string, unknown>>`SELECT * FROM threads`

      yield* repository.saveMessage(received(1), details())
      const first = yield* read
      yield* repository.saveMessage(received(1), details())

      return { first, second: yield* read }
    })
  )

  expect<unknown>(rows.second).toEqual(rows.first)
})

test('saving into the thread of another mailbox fails and changes nothing', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient
      const snapshot = Effect.all({
        attachments: sql<Record<string, unknown>>`SELECT * FROM attachments`,
        messages: sql<Record<string, unknown>>`SELECT * FROM messages`,
        threads: sql<Record<string, unknown>>`SELECT * FROM threads`
      })

      yield* repository.saveMessage(received(1, { mailbox: billing }), details())
      yield* repository.setFlags('thread-1' as ThreadId, {
        isArchived: true,
        isRead: true
      })
      const before = yield* snapshot

      const error = yield* Effect.flip(
        repository.saveMessage(
          received(2, { threadId: 'thread-1' }),
          details({ attachments: [attachment] })
        )
      )

      return { after: yield* snapshot, before, error }
    })
  )

  expect<unknown>(result.error).toEqual(
    new ThreadInOtherMailbox({ mailbox: hello, threadId: 'thread-1' })
  )
  expect<unknown>(result.after).toEqual(result.before)
})

test('messages of another mailbox in a thread are not shown', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient

      yield* repository.saveMessage(received(1, { mailbox: billing }), details())
      yield* sql`
        INSERT INTO messages (
          id, thread_id, mailbox_address, state, from_address, from_name, to_json,
          cc_json, subject, text, created_at
        ) VALUES (
          'intruder', 'thread-1', 'hello@acme.dev', 'received', 'x@evil.com',
          'Intruder', '[]', '[]', 'Hi', 'Hi', '2026-01-01T00:05:00.000Z'
        )
      `

      const found = yield* repository.findThread('thread-1' as ThreadId)
      const listed = yield* repository.listThreads({
        ...openQuery,
        mailboxes: [billing]
      })

      return {
        ids: Option.map(found, (thread) =>
          thread.messages.map((message) => message.id)
        ),
        listed
      }
    })
  )

  expect<unknown>(result).toEqual({
    ids: Option.some(['message-1']),
    listed: { nextCursor: null, threads: [{ ...summary(1), mailbox: billing }] }
  })
})

test('a text of 3 MB is cut at 500 KB on a character boundary and stays searchable', async () => {
  const text = `payout ${'é'.repeat(1_500_000)}`
  const html = `<p>${'a'.repeat(600_000)}</p>`

  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository

      yield* repository.saveMessage(received(1, { html, text }), details())

      return {
        found: yield* repository.findThread('thread-1' as ThreadId),
        listed: yield* repository.listThreads({
          ...openQuery,
          search: 'payout'
        })
      }
    })
  )

  // 7 bytes for "payout ", then 2 bytes per character: 499 999 bytes fit.
  expect<unknown>(result).toEqual({
    found: Option.some({
      id: 'thread-1',
      isArchived: false,
      isRead: false,
      mailbox: hello,
      messages: [
        {
          ...storedMessage(1),
          html: html.slice(0, 500_000),
          isTruncated: true,
          providerMessageId: null,
          text: `payout ${'é'.repeat(249_996)}`
        }
      ],
      subject: 'Subject 1'
    }),
    listed: { nextCursor: null, threads: [summary(1)] }
  })
})

test('deleting from the search index looks the row up by rowid', async () => {
  const plans = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const plan = (statement: string) =>
        sql
          .unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${statement}`)
          .pipe(Effect.map((rows) => rows.map((row) => row.detail)))

      return {
        byRowid: yield* plan('DELETE FROM messages_search WHERE rowid = 1'),
        byText: yield* plan("DELETE FROM messages_search WHERE text = 'x'")
      }
    })
  )

  // The "=" after the colon is the FTS5 rowid lookup. Without it the whole
  // index is scanned.
  expect<unknown>(plans).toEqual({
    byRowid: ['SCAN messages_search VIRTUAL TABLE INDEX 0:='],
    byText: ['SCAN messages_search VIRTUAL TABLE INDEX 0:']
  })
})

test('long headers are cut so the row stays within D1 limits', async () => {
  const addresses = [...Array(5000).keys()].map((index) =>
    decodeEmail(`person-${index}@example.com`)
  )
  const references = [...Array(80).keys()].map((index) => `<ref-${index}@x.com>`)

  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient

      const outcome = yield* repository.saveMessage(
        {
          ...received(1),
          cc: addresses.slice(0, 300),
          subject: 'é'.repeat(3_000_000),
          to: addresses
        },
        details({ references })
      )
      const found = yield* repository.findThread('thread-1' as ThreadId)

      return {
        outcome,
        references: yield* sql<{ references_json: string }>`
          SELECT references_json FROM messages
        `,
        stored: Option.map(found, (thread) => ({
          subject: thread.subject,
          messages: thread.messages
        }))
      }
    })
  )

  expect<unknown>(result).toEqual({
    outcome: 'stored',
    references: [{ references_json: JSON.stringify(references.slice(30)) }],
    stored: Option.some({
      subject: 'é'.repeat(1000),
      messages: [
        {
          ...storedMessage(1),
          cc: addresses.slice(0, 200),
          isTruncated: true,
          providerMessageId: null,
          subject: 'é'.repeat(1000),
          to: addresses.slice(0, 200)
        }
      ]
    })
  })
})

test('a long sender name, In-Reply-To and authentication result are cut at 998 characters', async () => {
  const long = 'x'.repeat(5000)

  const rows = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient

      yield* repository.saveMessage(
        { ...received(1), from: { address: stripe, name: long } },
        details({
          authentication: { dkim: long, dmarc: 'pass', spf: null },
          inReplyTo: `<${long}>`
        })
      )

      return yield* sql<{
        authentication_json: string
        from_name: string
        in_reply_to: string
      }>`SELECT from_name, in_reply_to, authentication_json FROM messages`
    })
  )

  expect(
    rows.map((row) => ({
      authentication: JSON.parse(row.authentication_json),
      fromName: row.from_name.length,
      inReplyTo: row.in_reply_to.length
    }))
  ).toEqual([
    {
      authentication: { dkim: 'x'.repeat(998), dmarc: 'pass', spf: null },
      fromName: 998,
      inReplyTo: 998
    }
  ])
})

test('a long failure reason, provider id and attachment type are cut too', async () => {
  const long = 'x'.repeat(5000)

  const rows = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient

      yield* repository.saveMessage(
        { ...draft(), reason: long, state: 'failed' },
        details({
          attachments: [
            {
              contentType: `text/${long}`,
              filename: long,
              id: 'attachment-long',
              sizeInBytes: 1,
              storageKey: 'attachments/hello@acme.dev/uploads/long'
            }
          ]
        })
      )
      yield* repository.saveMessage(
        {
          ...draft(),
          id: 'draft-2' as MessageId,
          providerMessageId: long,
          sentAt: new Date(0),
          state: 'sent'
        },
        details()
      )

      return {
        attachments: yield* sql<{ content_type: string; filename: string }>`
          SELECT content_type, filename FROM attachments
        `,
        messages: yield* sql<{
          failure_reason: string | null
          provider_message_id: string | null
        }>`SELECT failure_reason, provider_message_id FROM messages ORDER BY id`
      }
    })
  )

  expect({
    attachments: rows.attachments.map((row) => [
      row.content_type.length,
      row.filename.length
    ]),
    messages: rows.messages.map((row) => [
      row.failure_reason?.length ?? null,
      row.provider_message_id?.length ?? null
    ])
  }).toEqual({
    attachments: [[255, 255]],
    messages: [
      [998, null],
      [null, 998]
    ]
  })
})

test('a duplicate delivery also finishes the update of the message that won the race', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient

      yield* sql`
        INSERT INTO threads (
          id, mailbox_address, subject, last_message_at, is_read, is_archived
        ) VALUES ('thread-first', 'hello@acme.dev', 'First', '2026-01-01T00:00:00.000Z', 1, 1)
      `
      yield* sql`
        CREATE TRIGGER other_save AFTER INSERT ON threads WHEN new.id = 'thread-1'
        BEGIN
          INSERT INTO messages (
            id, thread_id, mailbox_address, state, rfc_message_id, from_address,
            to_json, cc_json, subject, text, created_at
          ) VALUES (
            'message-first', 'thread-first', 'hello@acme.dev', 'received',
            '<one@stripe.com>', 'support@stripe.com', '[]', '[]', 'First', 'First',
            '2026-01-01T00:00:00.000Z'
          );
        END
      `

      const outcome = yield* repository.saveMessage(
        received(1),
        details({ rfcMessageId: '<one@stripe.com>' })
      )

      return {
        outcome,
        threads: yield* sql<{ id: string; is_archived: number; is_read: number }>`
          SELECT id, is_read, is_archived FROM threads
        `
      }
    })
  )

  expect<unknown>(result).toEqual({
    outcome: 'duplicate',
    threads: [{ id: 'thread-first', is_archived: 0, is_read: 0 }]
  })
})

test('a send outcome that fails after its message row leaves the attachment rows of the draft', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient

      yield* repository.saveMessage(
        draft(),
        details({ attachments: [attachment], createdBy: chris })
      )
      yield* sql`UPDATE messages SET state = 'queued', queued_at = 'claim-a' WHERE id = 'draft-1'`
      // Every write after the guarded write of the message row fails.
      yield* sql.unsafe(`
        CREATE TRIGGER broken_attachments BEFORE INSERT ON attachments BEGIN
          SELECT RAISE(ABORT, 'The database went away.');
        END
      `)
      yield* sql.unsafe(`
        CREATE TRIGGER broken_parties BEFORE INSERT ON message_parties BEGIN
          SELECT RAISE(ABORT, 'The database went away.');
        END
      `)

      const failure = yield* Effect.flip(
        repository.saveMessage(
          {
            ...draft(),
            providerMessageId: 'provider-1',
            sentAt: new Date(Date.UTC(2026, 0, 2)),
            state: 'sent'
          },
          details({
            attachments: [attachment],
            claimedAt: 'claim-a',
            createdBy: chris
          })
        )
      )

      return {
        attachments: yield* sql<{ id: string; message_id: string }>`
          SELECT id, message_id FROM attachments
        `,
        failed: failure._tag,
        messages: yield* sql<{ state: string; thread_updated: number }>`
          SELECT state, thread_updated FROM messages
        `
      }
    })
  )

  expect<unknown>(result).toEqual({
    attachments: [{ id: 'attachment-1', message_id: 'draft-1' }],
    failed: 'SqlError',
    messages: [{ state: 'sent', thread_updated: 0 }]
  })
})

test('a party write that fails in the outcome of a send leaves the old or the new set of party rows, never none', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient
      const parties = (id: string) => sql<{ address: string }>`
        SELECT address FROM message_parties WHERE message_id = ${id} ORDER BY address
      `
      // A draft to Stripe, claimed, whose send went to Chris instead.
      const failedOutcome = (id: string, trigger: string) =>
        Effect.gen(function* () {
          const drafted = {
            ...draft(),
            id: id as MessageId,
            threadId: `thread-${id}` as ThreadId
          }

          yield* repository.saveMessage(drafted, details({ createdBy: chris }))
          yield* sql`UPDATE messages SET state = 'queued', queued_at = 'claim-a' WHERE id = ${id}`
          yield* sql.unsafe(trigger)

          const failure = yield* Effect.flip(
            repository.saveMessage(
              {
                ...drafted,
                providerMessageId: `provider-${id}`,
                sentAt: new Date(Date.UTC(2026, 0, 2)),
                state: 'sent',
                to: [chris]
              },
              details({ claimedAt: 'claim-a', createdBy: chris })
            )
          )

          yield* sql.unsafe('DROP TRIGGER broken')

          return { failed: failure._tag, parties: yield* parties(id) }
        })

      return {
        failedDelete: yield* failedOutcome(
          'draft-delete',
          `CREATE TRIGGER broken BEFORE DELETE ON message_parties BEGIN
            SELECT RAISE(ABORT, 'The database went away.');
          END`
        ),
        failedInsert: yield* failedOutcome(
          'draft-insert',
          `CREATE TRIGGER broken BEFORE INSERT ON message_parties BEGIN
            SELECT RAISE(ABORT, 'The database went away.');
          END`
        )
      }
    })
  )

  expect<unknown>(result).toEqual({
    failedDelete: {
      failed: 'SqlError',
      parties: [{ address: 'chris@example.com' }, { address: 'support@stripe.com' }]
    },
    failedInsert: {
      failed: 'SqlError',
      parties: [{ address: 'support@stripe.com' }]
    }
  })
})

test('the repair writes nothing over a save that finished between its read and its write', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient

      // A send that failed, whose outcome save died after its message row.
      yield* repository.saveMessage(draft(), details({ createdBy: chris }))
      yield* sql`UPDATE messages SET state = 'queued', queued_at = 'claim-a' WHERE id = 'draft-1'`
      yield* sql.unsafe(`
        CREATE TRIGGER broken_threads BEFORE UPDATE ON threads BEGIN
          SELECT RAISE(ABORT, 'The database went away.');
        END
      `)
      yield* Effect.flip(
        repository.saveMessage(
          { ...draft(), reason: 'Refused', state: 'failed' },
          details({ claimedAt: 'claim-a', createdBy: chris })
        )
      )
      yield* sql.unsafe('DROP TRIGGER broken_threads')

      // After the repair read the message, a retry sent it and its save
      // finished: the row is sent, its party rows count from its time.
      yield* runBeforeStatement(2, [
        `UPDATE messages SET state = 'sent', sent_at = '2026-01-03T00:00:00.000Z', thread_updated = 1 WHERE id = 'draft-1'`,
        `UPDATE message_parties SET counts = 1, sent_or_received_at = '2026-01-03T00:00:00.000Z' WHERE message_id = 'draft-1'`
      ])
      yield* repository.finishInterruptedSave('draft-1' as MessageId)

      return yield* sql<{ address: string; counts: number; sent_or_received_at: string }>`
        SELECT address, counts, sent_or_received_at FROM message_parties
      `
    })
  )

  expect(result).toEqual([
    {
      address: 'support@stripe.com',
      counts: 1,
      sent_or_received_at: '2026-01-03T00:00:00.000Z'
    }
  ])
})

// A send to the mailbox itself whose outcome save died right after its
// message row: the party rows are still the draft's, and the draft's
// recipient was changed before the send. The copy that arrives carries the
// provider's Message-ID.
const sentToSelf: Message = {
  ...draft(),
  providerMessageId: '<provider-1@resend.dev>',
  sentAt: new Date(Date.UTC(2026, 0, 2)),
  state: 'sent',
  to: [hello, chris]
}

const cutOffSend = Effect.gen(function* () {
  const repository = yield* ThreadRepository
  const sql = yield* SqlClient

  yield* repository.saveMessage(draft(), details({ createdBy: chris }))
  yield* sql`UPDATE messages SET state = 'queued', queued_at = 'claim-a' WHERE id = 'draft-1'`
  yield* sql.unsafe(`
    CREATE TRIGGER broken_parties BEFORE INSERT ON message_parties BEGIN
      SELECT RAISE(ABORT, 'The database went away.');
    END
  `)

  const failure = yield* Effect.flip(
    repository.saveMessage(
      sentToSelf,
      details({
        claimedAt: 'claim-a',
        createdBy: chris,
        rfcMessageId: '<provider-1@resend.dev>'
      })
    )
  )

  yield* sql.unsafe('DROP TRIGGER broken_parties')

  return failure._tag
})

const copyOfSentToSelf: ReceivedMessage = {
  ...received(5, { threadId: 'thread-copy' }),
  from: { address: hello, name: null }
}

const partiesAndMessages = Effect.gen(function* () {
  const sql = yield* SqlClient

  return {
    messages: yield* sql<{ id: string; thread_updated: number }>`
      SELECT id, thread_updated FROM messages ORDER BY sequence
    `,
    parties: yield* sql<{ address: string; counts: number; message_id: string }>`
      SELECT message_id, address, counts FROM message_parties ORDER BY address
    `
  }
})

test('a copy of a cut-off send finishes it with the party rows of the stored message', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const failed = yield* cutOffSend
      const outcome = yield* repository.saveMessage(
        copyOfSentToSelf,
        details({ rfcMessageId: '<provider-1@resend.dev>' })
      )

      return { failed, outcome, ...(yield* partiesAndMessages) }
    })
  )

  expect<unknown>(result).toEqual({
    failed: 'SqlError',
    messages: [{ id: 'draft-1', thread_updated: 1 }],
    outcome: 'duplicate',
    parties: [{ address: 'chris@example.com', counts: 1, message_id: 'draft-1' }]
  })
})

test('a copy of a cut-off send that loses the race to it finishes it with the party rows of the stored message', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient
      const failed = yield* cutOffSend

      // The sent row takes the Message-ID after the copy looked for a
      // duplicate and before it writes its message row.
      yield* sql`UPDATE messages SET rfc_message_id = NULL WHERE id = 'draft-1'`
      yield* sql.unsafe(`
        CREATE TRIGGER other_save AFTER INSERT ON threads WHEN new.id = 'thread-copy'
        BEGIN
          UPDATE messages SET rfc_message_id = '<provider-1@resend.dev>' WHERE id = 'draft-1';
        END
      `)

      const outcome = yield* repository.saveMessage(
        copyOfSentToSelf,
        details({ rfcMessageId: '<provider-1@resend.dev>' })
      )

      return { failed, outcome, ...(yield* partiesAndMessages) }
    })
  )

  expect<unknown>(result).toEqual({
    failed: 'SqlError',
    messages: [{ id: 'draft-1', thread_updated: 1 }],
    outcome: 'duplicate',
    parties: [{ address: 'chris@example.com', counts: 1, message_id: 'draft-1' }]
  })
})
