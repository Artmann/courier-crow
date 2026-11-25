import { expect, test } from 'bun:test'
import { EmailAddress } from '@couriercrow/core'
import type { MessageId, ThreadId } from '@couriercrow/core'
import { Effect, Layer, Logger, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { TestClock } from 'effect/testing'

import { ContactQueries } from '../database/contact-queries'
import { DirectoryRepository } from '../database/directory-repository'
import { seedExampleDirectory, TestDatabase } from '../database/test-database'
import { ThreadRepository } from '../database/thread-repository'
import { finishInterruptedSaves } from './finish-interrupted-saves'

const layer = Layer.mergeAll(
  ContactQueries.layer,
  DirectoryRepository.layer,
  ThreadRepository.layer
).pipe(Layer.provideMerge(TestDatabase))

const decodeEmail = Schema.decodeUnknownSync(EmailAddress)
const chris = decodeEmail('chris@example.com')
const hello = decodeEmail('hello@acme.dev')
const stripe = decodeEmail('support@stripe.com')

const minute = 60 * 1000
const sentAt = Date.UTC(2026, 0, 2)

function draft(number: number) {
  return {
    cc: [],
    from: { address: hello, name: null },
    id: `draft-${number}` as MessageId,
    mailbox: hello,
    state: 'draft' as const,
    subject: 'Hello',
    text: 'Hi',
    threadId: `thread-${number}` as ThreadId,
    to: [stripe]
  }
}

const details = {
  attachments: [],
  authentication: null,
  createdBy: chris,
  inReplyTo: null,
  rawKey: null,
  references: [],
  rfcMessageId: null
}

test('finishes the save of mail that stopped after its message row, once it is an hour old, a bounded number per run', async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const repository = yield* ThreadRepository
        const contacts = yield* ContactQueries
        const sql = yield* SqlClient

        yield* seedExampleDirectory
        yield* TestClock.setTime(Date.UTC(2026, 0, 1))

        // Two sends whose outcome save died right after the message row was
        // written as sent: the thread, the counts and the contact were never
        // updated.
        for (const number of [1, 2]) {
          yield* repository.saveMessage(draft(number), details)
          yield* sql`
            UPDATE messages SET state = 'queued', queued_at = 'claim'
            WHERE id = ${`draft-${number}`}
          `
        }

        yield* sql.unsafe(`
          CREATE TRIGGER broken_parties BEFORE INSERT ON message_parties BEGIN
            SELECT RAISE(ABORT, 'The database went away.');
          END
        `)

        for (const number of [1, 2]) {
          yield* Effect.flip(
            repository.saveMessage(
              {
                ...draft(number),
                providerMessageId: `provider-${number}`,
                sentAt: new Date(sentAt),
                state: 'sent'
              },
              { ...details, claimedAt: 'claim' }
            )
          )
        }

        yield* sql.unsafe('DROP TRIGGER broken_parties')

        yield* TestClock.setTime(sentAt + 30 * minute)
        const tooRecent = yield* finishInterruptedSaves()

        yield* TestClock.setTime(sentAt + 90 * minute)
        const first = yield* finishInterruptedSaves({ limit: 1 })
        const second = yield* finishInterruptedSaves()
        const third = yield* finishInterruptedSaves()

        const contact = yield* contacts.findContact(hello, stripe)

        return {
          contact: Option.map(contact, (found) => ({
            lastSentAt: found.lastSentAt,
            sentCount: found.sentCount
          })),
          first,
          messages: yield* sql<{ id: string; thread_updated: number }>`
            SELECT id, thread_updated FROM messages ORDER BY id
          `,
          parties: yield* sql<{ counts: number; message_id: string; sent_or_received_at: string }>`
            SELECT message_id, counts, sent_or_received_at FROM message_parties
            ORDER BY message_id
          `,
          second,
          third,
          threads: yield* sql<{ id: string; last_message_at: string }>`
            SELECT id, last_message_at FROM threads ORDER BY id
          `,
          tooRecent
        }
      }).pipe(Effect.provide(Layer.merge(layer, TestClock.layer())))
    )
  )

  expect(result).toEqual({
    contact: Option.some({ lastSentAt: '2026-01-02T00:00:00.000Z', sentCount: 2 }),
    first: { failedSaves: 0, finishedSaves: 1 },
    messages: [
      { id: 'draft-1', thread_updated: 1 },
      { id: 'draft-2', thread_updated: 1 }
    ],
    parties: [
      { counts: 1, message_id: 'draft-1', sent_or_received_at: '2026-01-02T00:00:00.000Z' },
      { counts: 1, message_id: 'draft-2', sent_or_received_at: '2026-01-02T00:00:00.000Z' }
    ],
    second: { failedSaves: 0, finishedSaves: 1 },
    third: { failedSaves: 0, finishedSaves: 0 },
    threads: [
      { id: 'thread-1', last_message_at: '2026-01-02T00:00:00.000Z' },
      { id: 'thread-2', last_message_at: '2026-01-02T00:00:00.000Z' }
    ],
    tooRecent: { failedSaves: 0, finishedSaves: 0 }
  })
})

function runWithClock<Value, Failure>(
  program: Effect.Effect<Value, Failure, Layer.Success<typeof layer> | TestClock.TestClock>
): Promise<Value> {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* seedExampleDirectory
        yield* TestClock.setTime(Date.UTC(2026, 0, 1))

        return yield* program
      }).pipe(Effect.provide(Layer.mergeAll(layer, TestClock.layer(), Logger.layer([]))))
    ) as Effect.Effect<Value, Failure, never>
  )
}

// A draft to Stripe, claimed for a send.
const claimedDraft = Effect.gen(function* () {
  const repository = yield* ThreadRepository
  const sql = yield* SqlClient

  yield* repository.saveMessage(draft(1), details)
  yield* sql`UPDATE messages SET state = 'queued', queued_at = 'claim' WHERE id = 'draft-1'`
})

const partyRows = Effect.gen(function* () {
  const sql = yield* SqlClient

  return yield* sql<{ address: string; counts: number; sent_or_received_at: string }>`
    SELECT address, counts, sent_or_received_at FROM message_parties ORDER BY address
  `
})

test('after the outcome of a send stopped while removing the draft\'s party rows, the repair leaves only the sent ones', async () => {
  const result = await runWithClock(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const contacts = yield* ContactQueries
      const sql = yield* SqlClient

      yield* claimedDraft
      yield* sql.unsafe(`
        CREATE TRIGGER broken_prune BEFORE DELETE ON message_parties BEGIN
          SELECT RAISE(ABORT, 'The database went away.');
        END
      `)

      const failure = yield* Effect.flip(
        repository.saveMessage(
          {
            ...draft(1),
            providerMessageId: 'provider-1',
            sentAt: new Date(sentAt),
            state: 'sent',
            to: [chris]
          },
          { ...details, claimedAt: 'claim' }
        )
      )
      const afterFailure = yield* partyRows

      yield* sql.unsafe('DROP TRIGGER broken_prune')
      yield* TestClock.setTime(sentAt + 90 * minute)

      const finished = yield* finishInterruptedSaves()

      return {
        afterFailure,
        afterRepair: yield* partyRows,
        chris: Option.map(yield* contacts.findContact(hello, chris), (found) => found.sentCount),
        failed: failure._tag,
        finished,
        stripe: yield* contacts.findContact(hello, stripe)
      }
    })
  )

  expect<unknown>(result).toEqual({
    afterFailure: [
      { address: 'chris@example.com', counts: 1, sent_or_received_at: '2026-01-02T00:00:00.000Z' },
      { address: 'support@stripe.com', counts: 0, sent_or_received_at: '2026-01-01T00:00:00.000Z' }
    ],
    afterRepair: [
      { address: 'chris@example.com', counts: 1, sent_or_received_at: '2026-01-02T00:00:00.000Z' }
    ],
    chris: Option.some(1),
    failed: 'SqlError',
    finished: { failedSaves: 0, finishedSaves: 1 },
    stripe: Option.none()
  })
})

test('the repair finishes a failed send: the thread is reopened and unread, and no party row counts', async () => {
  const result = await runWithClock(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient

      yield* claimedDraft
      yield* repository.setFlags('thread-1' as ThreadId, { isArchived: true, isRead: true })
      yield* sql.unsafe(`
        CREATE TRIGGER broken_threads BEFORE UPDATE ON threads BEGIN
          SELECT RAISE(ABORT, 'The database went away.');
        END
      `)

      yield* Effect.flip(
        repository.saveMessage(
          { ...draft(1), reason: 'The address does not exist.', state: 'failed' },
          { ...details, claimedAt: 'claim' }
        )
      )

      yield* sql.unsafe('DROP TRIGGER broken_threads')

      const before = yield* sql<{ is_archived: number; is_read: number }>`
        SELECT is_read, is_archived FROM threads
      `

      yield* TestClock.setTime(Date.UTC(2026, 0, 1, 2))

      return {
        before,
        finished: yield* finishInterruptedSaves(),
        messages: yield* sql<{ state: string; thread_updated: number }>`
          SELECT state, thread_updated FROM messages
        `,
        parties: yield* partyRows,
        threads: yield* sql<{ is_archived: number; is_read: number }>`
          SELECT is_read, is_archived FROM threads
        `
      }
    })
  )

  expect(result).toEqual({
    before: [{ is_archived: 1, is_read: 1 }],
    finished: { failedSaves: 0, finishedSaves: 1 },
    messages: [{ state: 'failed', thread_updated: 1 }],
    parties: [
      { address: 'support@stripe.com', counts: 0, sent_or_received_at: '2026-01-01T00:00:00.000Z' }
    ],
    threads: [{ is_archived: 0, is_read: 0 }]
  })
})

test('the repair never picks a draft or a queued message', async () => {
  const result = await runWithClock(
    Effect.gen(function* () {
      const repository = yield* ThreadRepository
      const sql = yield* SqlClient

      yield* repository.saveMessage(draft(1), details)
      yield* repository.saveMessage(draft(2), details)
      yield* sql`UPDATE messages SET state = 'queued', queued_at = 'claim' WHERE id = 'draft-2'`
      // As if their saves had stopped after the message row, a day ago.
      yield* sql`UPDATE messages SET thread_updated = 0`

      yield* TestClock.setTime(Date.UTC(2026, 0, 2))

      return {
        finished: yield* finishInterruptedSaves(),
        messages: yield* sql<{ id: string; state: string; thread_updated: number }>`
          SELECT id, state, thread_updated FROM messages ORDER BY id
        `
      }
    })
  )

  expect(result).toEqual({
    finished: { failedSaves: 0, finishedSaves: 0 },
    messages: [
      { id: 'draft-1', state: 'draft', thread_updated: 0 },
      { id: 'draft-2', state: 'queued', thread_updated: 0 }
    ]
  })
})

const receivedMessage = {
  cc: [],
  from: { address: stripe, name: 'Stripe' },
  html: null,
  isParsed: true,
  mailbox: hello,
  receivedAt: new Date(Date.UTC(2026, 0, 1)),
  state: 'received' as const,
  subject: 'Hello',
  text: 'Hi',
  to: [hello]
}

test('a message that fails is logged and skipped, and the ones after it are finished', async () => {
  const logged: unknown[] = []
  const recording = Logger.layer([Logger.make(({ message }) => logged.push(message))])
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const repository = yield* ThreadRepository
        const sql = yield* SqlClient

        yield* seedExampleDirectory
        yield* TestClock.setTime(Date.UTC(2026, 0, 1))
        // Three saves stop after their message row.
        yield* sql.unsafe(`
          CREATE TRIGGER broken_threads BEFORE UPDATE ON threads BEGIN
            SELECT RAISE(ABORT, 'The database went away.');
          END
        `)

        for (const number of [1, 2, 3]) {
          yield* Effect.flip(
            repository.saveMessage(
              {
                ...receivedMessage,
                id: `message-${number}` as MessageId,
                threadId: `thread-${number}` as ThreadId
              },
              { ...details, createdBy: null }
            )
          )
        }

        yield* sql.unsafe('DROP TRIGGER broken_threads')
        // The first one keeps failing.
        yield* sql.unsafe(`
          CREATE TRIGGER broken_first BEFORE INSERT ON message_parties
          WHEN new.message_id = 'message-1' BEGIN
            SELECT RAISE(ABORT, 'The database went away.');
          END
        `)
        yield* sql`DELETE FROM message_parties`

        yield* TestClock.setTime(Date.UTC(2026, 0, 1, 2))

        return {
          first: yield* finishInterruptedSaves(),
          messages: yield* sql<{ id: string; thread_updated: number }>`
            SELECT id, thread_updated FROM messages ORDER BY id
          `,
          second: yield* finishInterruptedSaves()
        }
      }).pipe(
        Effect.provide(Layer.mergeAll(layer, TestClock.layer(), recording))
      )
    )
  )

  expect(logged.map((message) => (Array.isArray(message) ? message[0] : message))).toEqual([
    'The save of a message could not be finished. It is tried again tomorrow.',
    'The save of a message could not be finished. It is tried again tomorrow.'
  ])
  expect(result).toEqual({
    first: { failedSaves: 1, finishedSaves: 2 },
    messages: [
      { id: 'message-1', thread_updated: 0 },
      { id: 'message-2', thread_updated: 1 },
      { id: 'message-3', thread_updated: 1 }
    ],
    second: { failedSaves: 1, finishedSaves: 0 }
  })
})

test('takes the party rows from the stored message, and none for a sender that stands in for an unreadable From', async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const repository = yield* ThreadRepository
        const sql = yield* SqlClient
        const received = {
          cc: [],
          from: { address: stripe, name: 'Stripe' },
          html: null,
          isParsed: true,
          mailbox: hello,
          receivedAt: new Date(Date.UTC(2026, 0, 1)),
          state: 'received' as const,
          subject: 'Hello',
          text: 'Hi',
          to: [hello]
        }

        yield* seedExampleDirectory
        yield* TestClock.setTime(Date.UTC(2026, 0, 1))
        // The thread update fails, after the message row is written.
        yield* sql.unsafe(`
          CREATE TRIGGER broken_threads BEFORE UPDATE ON threads BEGIN
            SELECT RAISE(ABORT, 'The database went away.');
          END
        `)

        yield* Effect.flip(
          repository.saveMessage(
            { ...received, id: 'message-1' as MessageId, threadId: 'thread-1' as ThreadId },
            { ...details, createdBy: null }
          )
        )
        yield* Effect.flip(
          repository.saveMessage(
            {
              ...received,
              from: { address: decodeEmail('bounce@relay.example.com'), name: null },
              id: 'message-2' as MessageId,
              threadId: 'thread-2' as ThreadId
            },
            { ...details, createdBy: null, isFallbackSender: true }
          )
        )

        yield* sql.unsafe('DROP TRIGGER broken_threads')
        // Whatever party rows there were are gone.
        yield* sql`DELETE FROM message_parties`

        yield* TestClock.setTime(Date.UTC(2026, 0, 1, 2))
        const finished = yield* finishInterruptedSaves()

        return {
          finished,
          messages: yield* sql<{ id: string; thread_updated: number }>`
            SELECT id, thread_updated FROM messages ORDER BY id
          `,
          parties: yield* sql<{ address: string; counts: number; message_id: string; name: string }>`
            SELECT message_id, address, name, counts FROM message_parties ORDER BY message_id
          `
        }
      }).pipe(Effect.provide(Layer.merge(layer, TestClock.layer())))
    )
  )

  expect(result).toEqual({
    finished: { failedSaves: 0, finishedSaves: 2 },
    messages: [
      { id: 'message-1', thread_updated: 1 },
      { id: 'message-2', thread_updated: 1 }
    ],
    parties: [
      { address: 'support@stripe.com', counts: 1, message_id: 'message-1', name: 'Stripe' }
    ]
  })
})
