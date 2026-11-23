import { expect, test } from 'bun:test'
import { Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { EmailAddress } from '@mailbox/core'
import type {
  Message,
  MessageId,
  ReceivedMessage,
  ThreadId
} from '@mailbox/core'

import { DirectoryRepository } from './directory-repository'
import { seedExampleDirectory, TestDatabase } from './test-database'
import { ThreadRepository } from './thread-repository'
import type { StoredMessageDetails } from './thread-repository'

const layer = Layer.mergeAll(
  DirectoryRepository.layer,
  ThreadRepository.layer
).pipe(Layer.provideMerge(TestDatabase))

const decodeEmail = Schema.decodeUnknownSync(EmailAddress)
const billing = decodeEmail('billing@acme.dev')
const chris = decodeEmail('chris@example.com')
const hello = decodeEmail('hello@acme.dev')
const stripe = decodeEmail('support@stripe.com')

function run<A, E>(
  program: Effect.Effect<
    A,
    E,
    DirectoryRepository | SqlClient | ThreadRepository
  >
): Promise<A> {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* seedExampleDirectory

        return yield* program
      }).pipe(Effect.provide(layer))
    ) as Effect.Effect<A, E, never>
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

function received(
  number: number,
  overrides: Partial<{
    mailbox: typeof hello
    subject: string
    text: string
    threadId: string
  }> = {}
): ReceivedMessage {
  return {
    cc: [],
    from: { address: stripe, name: 'Stripe' },
    html: null,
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

test('saving the same Message-ID twice stores once and reports a duplicate', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient
      const extra = details({ rfcMessageId: '<one@stripe.com>' })

      const first = yield* repository.saveMessage(received(1), extra)
      const second = yield* repository.saveMessage(received(2), extra)
      const rows = yield* sql<{ id: string }>`SELECT id FROM messages`

      return { first, rows, second }
    })
  )

  expect<unknown>(result).toEqual({
    first: 'stored',
    rows: [{ id: 'message-1' }],
    second: 'duplicate'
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
      const draft: Message = {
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

      yield* repository.saveMessage(draft, details({ createdBy: chris }))
      yield* repository.saveMessage(
        { ...draft, state: 'queued' },
        details({ createdBy: chris })
      )

      return yield* repository.findThread('thread-draft' as ThreadId)
    })
  )

  expect(Option.map(thread, (found) => found.messages.map((m) => m.state))).toEqual(
    Option.some(['queued'])
  )
})

test('a received message creates an unread thread and stores everything', async () => {
  const thread = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const message: Message = {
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
              storageKey: 'attachments/1'
            }
          ],
          authentication: { dkim: 'pass', dmarc: 'pass', spf: 'fail' },
          rawKey: 'raw/1',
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
          attachments: [
            {
              contentType: 'application/pdf',
              filename: 'invoice.pdf',
              id: 'attachment-1',
              sizeInBytes: 12
            }
          ],
          authentication: { dkim: 'pass', dmarc: 'pass', spf: 'fail' },
          cc: [],
          createdAt: '2026-01-01T00:01:00.000Z',
          failureReason: null,
          from: { address: stripe, name: 'Stripe' },
          html: '<p>Text 1</p>',
          id: 'message-1',
          isParsed: false,
          rfcMessageId: '<one@stripe.com>',
          sentAt: null,
          state: 'received',
          subject: 'Subject 1',
          text: 'Text 1',
          to: [hello]
        }
      ],
      subject: 'Subject 1'
    })
  )
})

test('a received message reopens an archived, read thread', async () => {
  const thread = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const id = 'thread-1' as ThreadId

      yield* repository.saveMessage(received(1), details())
      yield* repository.setFlags(id, { isArchived: true, isRead: true })
      const flagged = yield* repository.findThread(id)
      yield* repository.saveMessage(
        received(2, { threadId: 'thread-1' }),
        details()
      )
      const reopened = yield* repository.findThread(id)

      return { flagged, reopened }
    })
  )

  expect<unknown>([
    Option.map(thread.flagged, (found) => [found.isArchived, found.isRead]),
    Option.map(thread.reopened, (found) => [
      found.isArchived,
      found.isRead,
      found.messages.length
    ])
  ]).toEqual([Option.some([true, true]), Option.some([false, false, 2])])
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

  expect(Option.map(thread, (found) => [found.isArchived, found.isRead])).toEqual(
    Option.some([false, true])
  )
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

test('listThreads pages 50 at a time, newest first', async () => {
  const pages = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository

      for (let number = 1; number <= 55; number += 1) {
        yield* repository.saveMessage(received(number), details())
      }

      const query = {
        cursor: null,
        filter: 'open' as const,
        mailbox: hello,
        search: null
      }
      const first = yield* repository.listThreads(query)
      const second = yield* repository.listThreads({
        ...query,
        cursor: first.nextCursor
      })

      return { first, second }
    })
  )

  expect(pages.first.threads.length).toEqual(50)
  expect<unknown>(pages.first.threads[0]?.id).toEqual('thread-55')
  expect<unknown>(pages.first.threads[49]?.id).toEqual('thread-6')
  expect(pages.first.nextCursor === null).toEqual(false)
  expect<unknown>(pages.second).toEqual({
    nextCursor: null,
    threads: [5, 4, 3, 2, 1].map((number) => ({
      id: `thread-${number}`,
      isRead: false,
      lastMessageAt: new Date(Date.UTC(2026, 0, 1, 0, number)).toISOString(),
      participants: ['Stripe'],
      subject: `Subject ${number}`
    }))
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

      const list = (filter: 'archived' | 'open' | 'unread') =>
        repository
          .listThreads({ cursor: null, filter, mailbox: hello, search: null })
          .pipe(Effect.map((page) => page.threads.map((thread) => thread.id)))

      return {
        archived: yield* list('archived'),
        open: yield* list('open'),
        unread: yield* list('unread')
      }
    })
  )

  expect<unknown>(lists).toEqual({
    archived: ['thread-1'],
    open: ['thread-3', 'thread-2'],
    unread: ['thread-3']
  })
})

test('listThreads searches message text', async () => {
  const ids = await run(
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

      const page = yield* repository.listThreads({
        cursor: null,
        filter: 'open',
        mailbox: hello,
        search: 'payout'
      })

      return page.threads.map((thread) => thread.id)
    })
  )

  expect<unknown>(ids).toEqual(['thread-1'])
})

test('listThreads takes punctuation in a search as plain text', async () => {
  const ids = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository

      yield* repository.saveMessage(received(1), details())

      const page = yield* repository.listThreads({
        cursor: null,
        filter: 'open',
        mailbox: hello,
        search: 'AND "payout" OR *'
      })

      return page.threads.map((thread) => thread.id)
    })
  )

  expect<unknown>(ids).toEqual([])
})

test('archived mailboxes keep their threads', async () => {
  const ids = await run(
    Effect.gen(function* () {
      const directory = yield* DirectoryRepository
      const repository = yield* ThreadRepository

      yield* repository.saveMessage(received(1), details())
      yield* directory.applyChanges([
        { _tag: 'ArchiveMailbox', address: hello }
      ])

      const page = yield* repository.listThreads({
        cursor: null,
        filter: 'open',
        mailbox: hello,
        search: null
      })

      return page.threads.map((thread) => thread.id)
    })
  )

  expect<unknown>(ids).toEqual(['thread-1'])
})

test('purging a mailbox returns its storage keys and removes its mail', async () => {
  const result = await run(
    Effect.gen(function* () {
      const directory = yield* DirectoryRepository
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient

      yield* repository.saveMessage(
        received(1, { mailbox: billing }),
        details({
          attachments: [
            {
              contentType: 'text/plain',
              filename: 'a.txt',
              id: 'attachment-1',
              sizeInBytes: 1,
              storageKey: 'attachments/1'
            }
          ],
          rawKey: 'raw/1'
        })
      )
      yield* repository.saveMessage(received(2), details({ rawKey: 'raw/2' }))
      yield* directory.applyChanges([
        { _tag: 'ArchiveMailbox', address: billing }
      ])

      const keys = yield* directory.purgeMailbox(billing)
      const messages = yield* sql<{ id: string }>`SELECT id FROM messages`
      const threads = yield* sql<{ id: string }>`SELECT id FROM threads`
      const attachments = yield* sql<{ id: string }>`SELECT id FROM attachments`
      const search = yield* sql<{ message_id: string }>`
        SELECT message_id FROM messages_search
      `

      return { attachments, keys: [...keys].sort(), messages, search, threads }
    })
  )

  expect<unknown>(result).toEqual({
    attachments: [],
    keys: ['attachments/1', 'raw/1'],
    messages: [{ id: 'message-2' }],
    search: [{ message_id: 'message-2' }],
    threads: [{ id: 'thread-2' }]
  })
})

const attachment = {
  contentType: 'text/plain',
  filename: 'a.txt',
  id: 'attachment-1',
  sizeInBytes: 1,
  storageKey: 'attachments/1'
}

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
      const page = repository.listThreads({
        cursor: null,
        filter: 'open',
        mailbox: hello,
        search: null
      })

      // An unknown state fails the message insert, after the attachments.
      const failure = yield* Effect.flip(
        repository.saveMessage({ ...message, state: 'bogus' as never }, extra)
      )
      const attachmentsAfterFailure = yield* sql<{ id: string }>`
        SELECT id FROM attachments
      `
      const listedAfterFailure = yield* page
      const foundAfterFailure = yield* repository.findThread(message.threadId)

      const retried = yield* repository.saveMessage(message, extra)
      const messages = yield* sql<{ id: string }>`SELECT id FROM messages`
      const attachments = yield* sql<{ id: string; mailbox_address: string }>`
        SELECT id, mailbox_address FROM attachments
      `
      const listed = yield* page

      return {
        attachmentsAfterFailure,
        failed: failure._tag,
        foundAfterFailure,
        listed: listed.threads.map((thread) => thread.id),
        listedAfterFailure,
        messages,
        attachments,
        retried
      }
    })
  )

  expect<unknown>(result).toEqual({
    attachments: [{ id: 'attachment-1', mailbox_address: 'hello@acme.dev' }],
    attachmentsAfterFailure: [{ id: 'attachment-1' }],
    failed: 'SqlError',
    foundAfterFailure: Option.none(),
    listed: ['thread-1'],
    listedAfterFailure: { nextCursor: null, threads: [] },
    messages: [{ id: 'message-1' }],
    retried: 'stored'
  })
})

test('a draft that becomes sent leaves one row and one set of attachments', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient
      const draft: Message = {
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
      const extra = details({ attachments: [attachment], createdBy: chris })

      yield* repository.saveMessage(draft, extra)
      yield* repository.saveMessage(
        {
          ...draft,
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

      const ids = Array.from(
        { length: 120 },
        (_, index) => `<id-${index + 1}@stripe.com>`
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

test('removing a domain leaves its archived mailboxes and their mail', async () => {
  const result = await run(
    Effect.gen(function* () {
      const directory = yield* DirectoryRepository
      const repository = yield* ThreadRepository

      yield* repository.saveMessage(received(1), details())
      yield* directory.applyChanges([
        { _tag: 'ArchiveMailbox', address: hello },
        { _tag: 'RemoveDomain', domain: 'acme.dev' as never }
      ])

      const state = yield* directory.currentState()
      const page = yield* repository.listThreads({
        cursor: null,
        filter: 'open',
        mailbox: hello,
        search: null
      })

      return {
        domains: state.domains,
        mailboxes: state.mailboxes.map((mailbox) => mailbox.address),
        threads: page.threads.map((thread) => thread.id)
      }
    })
  )

  expect<unknown>(result).toEqual({
    domains: [],
    mailboxes: ['billing@acme.dev', 'hello@acme.dev'],
    threads: ['thread-1']
  })
})

test('purging twice does not fail the second time', async () => {
  const result = await run(
    Effect.gen(function* () {
      const directory = yield* DirectoryRepository
      const repository = yield* ThreadRepository

      yield* repository.saveMessage(
        received(1, { mailbox: billing }),
        details({ attachments: [attachment], rawKey: 'raw/1' })
      )
      yield* directory.applyChanges([
        { _tag: 'ArchiveMailbox', address: billing }
      ])

      return {
        first: [...(yield* directory.purgeMailbox(billing))].sort(),
        second: yield* directory.purgeMailbox(billing)
      }
    })
  )

  expect<unknown>(result).toEqual({
    first: ['attachments/1', 'raw/1'],
    second: []
  })
})
