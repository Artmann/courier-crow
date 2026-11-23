import { expect, test } from 'bun:test'
import { EmailAddress } from '@mailbox/core'
import type { MessageId, ReceivedMessage, ThreadId } from '@mailbox/core'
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
    purged: { deletedMessages: 1 },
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
    second: { deletedMessages: 0 }
  })
})
