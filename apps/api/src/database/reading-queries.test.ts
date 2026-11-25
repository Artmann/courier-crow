import { expect, test } from 'bun:test'
import { EmailAddress } from '@couriercrow/core'
import type { ThreadId } from '@couriercrow/core'
import { Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'

import { RawMailStore, RawMailStoreMemory } from '../storage/raw-mail-store'
import { seedMail } from '../testing/seed-mail'
import { DirectoryRepository } from './directory-repository'
import { ReadingQueries } from './reading-queries'
import { seedExampleDirectory, TestDatabase } from './test-database'
import { ThreadRepository } from './thread-repository'

const layer = Layer.mergeAll(
  DirectoryRepository.layer,
  RawMailStoreMemory,
  ReadingQueries.layer,
  ThreadRepository.layer
).pipe(Layer.provideMerge(TestDatabase))

const decodeEmail = Schema.decodeUnknownSync(EmailAddress)
const billing = decodeEmail('billing@acme.dev')
const chris = decodeEmail('chris@example.com')
const hello = decodeEmail('hello@acme.dev')
const sam = decodeEmail('sam@example.com')

function run<Value, Failure>(
  program: Effect.Effect<
    Value,
    Failure,
    DirectoryRepository | RawMailStore | ReadingQueries | SqlClient | ThreadRepository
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

test('finds a person and their name, and nobody else', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* ReadingQueries

      return {
        chris: yield* queries.findPerson(chris),
        stranger: yield* queries.findPerson(decodeEmail('chris@other.com'))
      }
    })
  )

  expect(result).toEqual({
    chris: Option.some({ name: 'Chris' }),
    stranger: Option.none()
  })
})

test('unread counts ignore a thread without messages', async () => {
  const mailboxes = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* sql`
        INSERT INTO threads (
          id, mailbox_address, subject, last_message_at, is_read, is_archived
        ) VALUES ('half', 'hello@acme.dev', 'Half', '2026-01-01T00:09:00.000Z', 0, 0)
      `

      return yield* (yield* ReadingQueries).mailboxesOf(chris)
    })
  )

  expect<unknown>(mailboxes).toEqual([
    { address: billing, state: 'active', unreadCount: 0 },
    { address: hello, state: 'active', unreadCount: 0 }
  ])
})

test('a mailbox that is being purged is not listed and gives no access', async () => {
  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const queries = yield* ReadingQueries

      yield* sql`UPDATE mailboxes SET state = 'purging' WHERE address = ${billing}`

      return {
        hasAccess: yield* queries.hasAccess(chris, billing),
        mailboxes: yield* queries.mailboxesOf(chris)
      }
    })
  )

  expect<unknown>(result).toEqual({
    hasAccess: false,
    mailboxes: [{ address: hello, state: 'active', unreadCount: 0 }]
  })
})

test('checks access per mailbox', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* ReadingQueries

      return {
        chrisBilling: yield* queries.hasAccess(chris, billing),
        samBilling: yield* queries.hasAccess(sam, billing),
        samHello: yield* queries.hasAccess(sam, hello)
      }
    })
  )

  expect(result).toEqual({
    chrisBilling: true,
    samBilling: false,
    samHello: true
  })
})

test('lists the mailboxes of a person, archived ones too, with unread counts', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* ReadingQueries
      const directory = yield* DirectoryRepository

      yield* seedMail('plain', 'hello@acme.dev')
      yield* directory.applyChanges([
        { _tag: 'ArchiveMailbox', address: billing }
      ])

      return {
        chris: yield* queries.mailboxesOf(chris),
        sam: yield* queries.mailboxesOf(sam)
      }
    })
  )

  expect(result).toEqual({
    chris: [
      { address: billing, state: 'archived', unreadCount: 0 },
      { address: hello, state: 'active', unreadCount: 1 }
    ],
    sam: [{ address: hello, state: 'active', unreadCount: 1 }]
  })
})

test('finds the mailbox of a thread, a message and an attachment', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* ReadingQueries
      const threads = yield* ThreadRepository
      const outcome = yield* seedMail('html-with-attachment', 'billing@acme.dev')

      if (outcome._tag !== 'Stored') {
        return yield* Effect.die('Expected the message to be stored.')
      }

      const thread = yield* threads.findThread(outcome.threadId)
      const message = Option.getOrThrow(thread).messages[0]
      const attachment = message?.attachments[0]

      return {
        attachment: yield* queries.findAttachment(attachment?.id ?? ''),
        message: yield* queries.findMessage(message?.id ?? ''),
        missing: yield* queries.findThreadMailbox('missing' as ThreadId),
        thread: yield* queries.findThreadMailbox(outcome.threadId)
      }
    })
  )

  expect(result).toEqual({
    attachment: Option.some({
      contentType: 'application/pdf',
      filename: 'invoice.pdf',
      mailbox: billing,
      storageKey: expect.stringMatching(
        /^attachments\/billing@acme\.dev\/[0-9a-f]{64}\/0$/
      )
    }),
    message: Option.some({
      mailbox: billing,
      rawKey: expect.stringMatching(/^raw\/billing@acme\.dev\/[0-9a-f]{64}\.eml$/)
    }),
    missing: Option.none(),
    thread: Option.some(billing)
  })
})

test('an unknown message or attachment id finds nothing', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* ReadingQueries

      return {
        attachment: yield* queries.findAttachment('nope'),
        message: yield* queries.findMessage('nope')
      }
    })
  )

  expect(result).toEqual({ attachment: Option.none(), message: Option.none() })
})

test('an attachment row whose mailbox differs from its message is not found', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* ReadingQueries
      const sql = yield* SqlClient
      const outcome = yield* seedMail('plain', 'billing@acme.dev')

      if (outcome._tag !== 'Stored') {
        return yield* Effect.die('Expected the message to be stored.')
      }

      yield* sql`
        INSERT INTO attachments (
          id, message_id, mailbox_address, filename, content_type,
          size_in_bytes, storage_key
        ) VALUES (
          'odd', ${outcome.messageId}, 'hello@acme.dev', 'a.txt', 'text/plain',
          1, 'attachments/hello@acme.dev/odd'
        )
      `

      return yield* queries.findAttachment('odd')
    })
  )

  expect<unknown>(result).toEqual(Option.none())
})
