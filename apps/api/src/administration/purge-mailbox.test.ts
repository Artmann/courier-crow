import { expect, test } from 'bun:test'
import { EmailAddress } from '@couriercrow/core'
import type { MessageId, ReceivedMessage, ThreadId } from '@couriercrow/core'
import { Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'

import {
  DirectoryRepository,
  MailboxNotArchived,
  MailboxNotFound
} from '../database/directory-repository'
import { seedExampleDirectory, TestDatabase } from '../database/test-database'
import { ThreadRepository } from '../database/thread-repository'
import {
  RawMailStore,
  RawMailStoreMemory,
  StorageError
} from '../storage/raw-mail-store'
import { purgeMailboxAndMail } from './purge-mailbox'

const decodeEmail = Schema.decodeUnknownSync(EmailAddress)
const billing = decodeEmail('billing@acme.dev')
const hello = decodeEmail('hello@acme.dev')
const stripe = decodeEmail('support@stripe.com')

type Services = DirectoryRepository | RawMailStore | SqlClient | ThreadRepository

function layerWith(
  store: Layer.Layer<RawMailStore>
): Layer.Layer<Services, unknown> {
  return Layer.mergeAll(
    DirectoryRepository.layer,
    ThreadRepository.layer,
    store
  ).pipe(Layer.provideMerge(TestDatabase))
}

function run<Value, Failure>(
  program: Effect.Effect<Value, Failure, Services>,
  layer: Layer.Layer<Services, unknown> = layerWith(RawMailStoreMemory)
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

function received(mailbox: typeof billing, number: number): ReceivedMessage {
  return {
    cc: [],
    from: { address: stripe, name: 'Stripe' },
    html: null,
    id: `message-${number}` as MessageId,
    isParsed: true,
    mailbox,
    receivedAt: new Date(Date.UTC(2026, 0, 1, 0, number)),
    state: 'received',
    subject: `Subject ${number}`,
    text: `Text ${number}`,
    threadId: `thread-${number}` as ThreadId,
    to: [mailbox]
  }
}

const keys = [
  'raw/billing@acme.dev/1.eml',
  'attachments/billing@acme.dev/1/0',
  'raw/hello@acme.dev/1.eml',
  'raw/billing@acme.dev.evil.com/1.eml',
  'raw/xbilling@acme.dev/1.eml',
  'attachments/xbilling@acme.dev/1/0'
]

// Saves one message in each of the two mailboxes, with objects in the store
// for both and for look-alike prefixes, and archives billing.
const setUp = Effect.gen(function* () {
  const directory = yield* DirectoryRepository
  const store = yield* RawMailStore
  const threads = yield* ThreadRepository

  yield* threads.saveMessage(received(billing, 1), {
    attachments: [
      {
        contentType: 'text/plain',
        filename: 'a.txt',
        id: 'attachment-1',
        sizeInBytes: 1,
        storageKey: 'attachments/billing@acme.dev/1/0'
      }
    ],
    authentication: null,
    createdBy: null,
    inReplyTo: null,
    rawKey: 'raw/billing@acme.dev/1.eml',
    references: [],
    rfcMessageId: null
  })
  yield* threads.saveMessage(received(hello, 2), {
    attachments: [],
    authentication: null,
    createdBy: null,
    inReplyTo: null,
    rawKey: 'raw/hello@acme.dev/1.eml',
    references: [],
    rfcMessageId: null
  })

  for (const key of keys) {
    yield* store.put(key, new TextEncoder().encode(key))
  }

  yield* directory.applyChanges([{ _tag: 'ArchiveMailbox', address: billing }])
})

const inspect = Effect.gen(function* () {
  const sql = yield* SqlClient
  const store = yield* RawMailStore
  const present: string[] = []

  for (const key of keys) {
    if (Option.isSome(yield* store.get(key))) {
      present.push(key)
    }
  }

  return {
    mailboxes: yield* sql<{ address: string }>`
      SELECT address FROM mailboxes ORDER BY address
    `,
    messages: yield* sql<{ id: string }>`SELECT id FROM messages ORDER BY id`,
    objects: present
  }
})

test('purges rows and objects of one mailbox only', async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* setUp

      return {
        purged: yield* purgeMailboxAndMail(billing),
        remaining: yield* inspect
      }
    })
  )

  expect<unknown>(result).toEqual({
    purged: { deletedMessages: 1, isFinished: true },
    remaining: {
      mailboxes: [{ address: 'hello@acme.dev' }],
      messages: [{ id: 'message-2' }],
      objects: [
        'raw/hello@acme.dev/1.eml',
        'raw/billing@acme.dev.evil.com/1.eml',
        'raw/xbilling@acme.dev/1.eml',
        'attachments/xbilling@acme.dev/1/0'
      ]
    }
  })
})

test('a purge removes the party rows and contact notes of the mailbox only', async () => {
  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* setUp

      for (const mailbox of [billing, hello]) {
        yield* sql`
          INSERT INTO contact_notes (mailbox_address, address, status, note, updated_by, updated_at)
          VALUES (${mailbox}, 'support@stripe.com', 'contacted', 'A note', 'chris@example.com', '2026-01-01T00:00:00.000Z')
        `
      }

      const before = yield* sql<{ mailbox_address: string }>`
        SELECT mailbox_address FROM message_parties ORDER BY mailbox_address
      `

      yield* purgeMailboxAndMail(billing)

      return {
        before,
        notes: yield* sql<{ mailbox_address: string }>`
          SELECT mailbox_address FROM contact_notes ORDER BY mailbox_address
        `,
        parties: yield* sql<{ mailbox_address: string }>`
          SELECT mailbox_address FROM message_parties ORDER BY mailbox_address
        `
      }
    })
  )

  expect<unknown>(result).toEqual({
    before: [
      { mailbox_address: 'billing@acme.dev' },
      { mailbox_address: 'hello@acme.dev' }
    ],
    notes: [{ mailbox_address: 'hello@acme.dev' }],
    parties: [{ mailbox_address: 'hello@acme.dev' }]
  })
})

test('a purge removes the delivery problems of the mailbox only', async () => {
  const rows = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* setUp
      yield* sql`UPDATE messages SET provider_message_id = '<' || id || '@acme.dev>'`
      yield* sql`
        INSERT INTO delivery_problems (provider_message_id, recipient, kind, occurred_at)
        VALUES
          ('<message-1@acme.dev>', 'kim@example.com', 'bounced', '2026-01-01T00:00:00.000Z'),
          ('<message-1@acme.dev>', 'sam@example.com', 'bounced', '2026-01-01T00:00:00.000Z'),
          ('<message-2@acme.dev>', 'kim@example.com', 'bounced', '2026-01-01T00:00:00.000Z')
      `
      yield* purgeMailboxAndMail(billing)

      return yield* sql`SELECT provider_message_id, recipient FROM delivery_problems`
    })
  )

  expect(rows).toEqual([
    { provider_message_id: '<message-2@acme.dev>', recipient: 'kim@example.com' }
  ])
})

test('a purge deletes at most 1000 objects per prefix in one call and is not finished while any remain', async () => {
  const result = await run(
    Effect.gen(function* () {
      const store = yield* RawMailStore
      const count = (prefix: string) =>
        Effect.gen(function* () {
          let found = 0

          for (let number = 0; number < 1500; number += 1) {
            if (Option.isSome(yield* store.get(`${prefix}${number}`))) {
              found += 1
            }
          }

          return found
        })

      yield* setUp

      for (let number = 0; number < 1500; number += 1) {
        yield* store.put(`raw/billing@acme.dev/extra-${number}`, new Uint8Array([1]))
      }

      const first = yield* purgeMailboxAndMail(billing)
      const afterFirst = yield* count('raw/billing@acme.dev/extra-')
      const second = yield* purgeMailboxAndMail(billing)

      return {
        afterFirst,
        afterSecond: yield* count('raw/billing@acme.dev/extra-'),
        first,
        remaining: yield* inspect,
        second
      }
    })
  )

  expect<unknown>(result).toEqual({
    afterFirst: 501,
    afterSecond: 0,
    first: { deletedMessages: 0, isFinished: false },
    remaining: {
      mailboxes: [{ address: 'hello@acme.dev' }],
      messages: [{ id: 'message-2' }],
      objects: [
        'raw/hello@acme.dev/1.eml',
        'raw/billing@acme.dev.evil.com/1.eml',
        'raw/xbilling@acme.dev/1.eml',
        'attachments/xbilling@acme.dev/1/0'
      ]
    },
    second: { deletedMessages: 1, isFinished: true }
  })
})

test('a purge never touches the stored mail of apps, even on the same domain', async () => {
  const keys = [
    'transactional/acme.dev/1.html',
    'transactional/acme.dev/1.txt'
  ]
  const result = await run(
    Effect.gen(function* () {
      const store = yield* RawMailStore

      yield* setUp

      for (const key of keys) {
        yield* store.put(key, new Uint8Array([1]))
      }

      yield* purgeMailboxAndMail(billing)

      const kept: string[] = []

      for (const key of keys) {
        if (Option.isSome(yield* store.get(key))) {
          kept.push(key)
        }
      }

      return kept
    })
  )

  expect(result).toEqual(keys)
})

test('a second purge after success fails with MailboxNotFound', async () => {
  const error = await run(
    Effect.gen(function* () {
      yield* setUp
      yield* purgeMailboxAndMail(billing)

      return yield* Effect.flip(purgeMailboxAndMail(billing))
    })
  )

  expect<unknown>(error).toEqual(new MailboxNotFound({ address: billing }))
})

test('an active mailbox is not purged and its objects stay', async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* setUp

      return {
        error: yield* Effect.flip(purgeMailboxAndMail(hello)),
        remaining: yield* inspect
      }
    })
  )

  expect<unknown>(result.error).toEqual(new MailboxNotArchived({ address: hello }))
  expect<unknown>(result.remaining.objects).toEqual(keys)
})

test('a storage failure leaves every row in place', async () => {
  const failingStore = Layer.effect(
    RawMailStore,
    Effect.gen(function* () {
      const memory = yield* RawMailStore

      return RawMailStore.of({
        ...memory,
        deleteByPrefix: () =>
          Effect.fail(new StorageError({ message: 'Storage is down.' }))
      })
    })
  ).pipe(Layer.provide(RawMailStoreMemory))

  const result = await run(
    Effect.gen(function* () {
      yield* setUp

      return {
        error: yield* Effect.flip(purgeMailboxAndMail(billing)),
        remaining: yield* inspect
      }
    }),
    layerWith(failingStore)
  )

  expect<unknown>(result).toEqual({
    error: new StorageError({ message: 'Storage is down.' }),
    remaining: {
      mailboxes: [
        { address: 'billing@acme.dev' },
        { address: 'hello@acme.dev' }
      ],
      messages: [{ id: 'message-1' }, { id: 'message-2' }],
      objects: keys
    }
  })
})

test('a purge that failed halfway can be run again', async () => {
  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* setUp

      // The row delete fails once it reaches the threads.
      yield* sql`
        CREATE TRIGGER stop_threads BEFORE DELETE ON threads
        BEGIN SELECT RAISE(ABORT, 'stopped'); END
      `
      const firstError = yield* Effect.flip(purgeMailboxAndMail(billing))
      const afterFailure = yield* inspect

      yield* sql`DROP TRIGGER stop_threads`

      return {
        afterFailure,
        firstError: firstError._tag,
        second: yield* purgeMailboxAndMail(billing),
        remaining: yield* inspect
      }
    })
  )

  expect<unknown>(result).toEqual({
    afterFailure: {
      mailboxes: [
        { address: 'billing@acme.dev' },
        { address: 'hello@acme.dev' }
      ],
      messages: [{ id: 'message-2' }],
      objects: [
        'raw/hello@acme.dev/1.eml',
        'raw/billing@acme.dev.evil.com/1.eml',
        'raw/xbilling@acme.dev/1.eml',
        'attachments/xbilling@acme.dev/1/0'
      ]
    },
    firstError: 'SqlError',
    remaining: {
      mailboxes: [{ address: 'hello@acme.dev' }],
      messages: [{ id: 'message-2' }],
      objects: [
        'raw/hello@acme.dev/1.eml',
        'raw/billing@acme.dev.evil.com/1.eml',
        'raw/xbilling@acme.dev/1.eml',
        'attachments/xbilling@acme.dev/1/0'
      ]
    },
    second: { deletedMessages: 0, isFinished: true }
  })
})

// Stores this many received messages in billing, each with an attachment
// row, with plain inserts: the save path is not what these tests look at.
function storeMessages(count: number) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient

    yield* sql`
      INSERT INTO threads (id, mailbox_address, subject, last_message_at)
      VALUES ('thread-many', 'billing@acme.dev', 'Many', '2026-01-01T00:00:00.000Z')
    `

    for (let number = 0; number < count; number += 1) {
      yield* sql`
        INSERT INTO messages (
          id, thread_id, mailbox_address, state, from_address, to_json, cc_json,
          subject, text, created_at
        ) VALUES (
          ${`many-${number}`}, 'thread-many', 'billing@acme.dev', 'received',
          'support@stripe.com', '[]', '[]', 'Many', 'Text',
          '2026-01-01T00:00:00.000Z'
        )
      `
      yield* sql`
        INSERT INTO attachments (
          id, message_id, mailbox_address, filename, content_type,
          size_in_bytes, storage_key
        ) VALUES (
          ${`many-attachment-${number}`}, ${`many-${number}`}, 'billing@acme.dev',
          'a.txt', 'text/plain', 1, ${`attachments/billing@acme.dev/many/${number}`}
        )
      `
      yield* sql`
        INSERT INTO message_parties (
          message_id, mailbox_address, address, name, direction, sent_or_received_at, counts
        )
        VALUES (
          ${`many-${number}`}, 'billing@acme.dev', ${`person-${number}@outside.com`}, NULL, 'from',
          '2026-01-01T00:00:00.000Z', 1
        )
      `
      yield* sql`
        INSERT INTO contact_notes (mailbox_address, address, status, note, updated_by, updated_at)
        VALUES ('billing@acme.dev', ${`person-${number}@outside.com`}, 'none', '', NULL, '2026-01-01T00:00:00.000Z')
      `
    }
  })
}

const counts = Effect.gen(function* () {
  const sql = yield* SqlClient
  const rows = yield* sql<{
    attachments: number
    mailboxes: number
    messages: number
    notes: number
    parties: number
    threads: number
  }>`
    SELECT
      (SELECT count(*) FROM attachments WHERE mailbox_address = 'billing@acme.dev') AS attachments,
      (SELECT count(*) FROM mailboxes WHERE address = 'billing@acme.dev') AS mailboxes,
      (SELECT count(*) FROM messages WHERE mailbox_address = 'billing@acme.dev') AS messages,
      (SELECT count(*) FROM contact_notes WHERE mailbox_address = 'billing@acme.dev') AS notes,
      (SELECT count(*) FROM message_parties WHERE mailbox_address = 'billing@acme.dev') AS parties,
      (SELECT count(*) FROM threads WHERE mailbox_address = 'billing@acme.dev') AS threads
  `

  return rows[0]
})

test('a mailbox with 1200 messages is purged fully, 500 rows per statement', async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* storeMessages(1200)
      yield* (yield* DirectoryRepository).applyChanges([
        { _tag: 'ArchiveMailbox', address: billing }
      ])

      const purged = yield* purgeMailboxAndMail(billing)

      return { after: yield* counts, purged }
    })
  )

  expect<unknown>(result).toEqual({
    after: { attachments: 0, mailboxes: 0, messages: 0, notes: 0, parties: 0, threads: 0 },
    purged: { deletedMessages: 1200, isFinished: true }
  })
})

test('a purge that stops after its share of the work finishes when it is run again', async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* storeMessages(1200)
      yield* (yield* DirectoryRepository).applyChanges([
        { _tag: 'ArchiveMailbox', address: billing }
      ])

      // Two statements of 500 attachment rows each.
      const first = yield* purgeMailboxAndMail(billing, { maxStatements: 2 })
      const between = yield* counts
      const state = yield* (yield* DirectoryRepository).findMailbox(billing)
      const second = yield* purgeMailboxAndMail(billing)

      return { between, first, second, state, after: yield* counts }
    })
  )

  expect<unknown>(result).toEqual({
    after: { attachments: 0, mailboxes: 0, messages: 0, notes: 0, parties: 0, threads: 0 },
    between: {
      attachments: 200,
      mailboxes: 1,
      messages: 1200,
      notes: 1200,
      parties: 1200,
      threads: 1
    },
    first: { deletedMessages: 0, isFinished: false },
    second: { deletedMessages: 1200, isFinished: true },
    state: Option.some('purging')
  })
})
