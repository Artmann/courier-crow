import { expect, test } from 'bun:test'
import { EmailAddress, queriesPerInvocation } from '@couriercrow/core'
import { Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'

import { DirectoryRepository } from '../database/directory-repository'
import {
  countStatements,
  seedExampleDirectory,
  TestDatabase
} from '../database/test-database'
import type { StatementCounter } from '../database/test-database'
import { ThreadRepository } from '../database/thread-repository'
import { RawMailStore, RawMailStoreMemory, StorageError } from '../storage/raw-mail-store'
import { parseMail } from './parse-mail'
import { receiveMail } from './receive-mail'

const memoryLayer = Layer.mergeAll(
  DirectoryRepository.layer,
  ThreadRepository.layer,
  RawMailStoreMemory
).pipe(Layer.provideMerge(TestDatabase))

const failingStore = Layer.succeed(
  RawMailStore,
  RawMailStore.of({
    delete: () => Effect.void,
    deleteByPrefix: () => Effect.succeed({ isDone: true }),
    get: () => Effect.succeed(Option.none()),
    list: () => Effect.succeed({ isTruncated: false, objects: [] }),
    put: () => Effect.fail(new StorageError({ message: 'Storage is down.' }))
  })
)
const failingLayer = Layer.mergeAll(
  DirectoryRepository.layer,
  ThreadRepository.layer,
  failingStore
).pipe(Layer.provideMerge(TestDatabase))

type Services =
  | DirectoryRepository
  | RawMailStore
  | SqlClient
  | StatementCounter
  | ThreadRepository

function run<A, E>(
  program: Effect.Effect<A, E, Services>,
  layer: Layer.Layer<Services, unknown> = memoryLayer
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

async function fixture(name: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(
    await Bun.file(new URL(`./fixtures/${name}.eml`, import.meta.url)).arrayBuffer()
  )
}

const receivedAt = new Date('2026-11-23T09:00:00Z')
const sender = 'support@stripe.com'
const trustedAuthenticationHost = 'mx.cloudflare.net'

function receive(name: string, recipient = 'hello@acme.dev') {
  return Effect.gen(function* () {
    return yield* receiveMail({
      raw: yield* Effect.promise(() => fixture(name)),
      receivedAt,
      recipient,
      sender,
      trustedAuthenticationHost
    })
  })
}

function readObject(key: string) {
  return Effect.gen(function* () {
    const store = yield* RawMailStore
    const body = yield* store.get(key)

    return Option.isSome(body)
      ? new Uint8Array(
          yield* Effect.promise(() => new Response(body.value).arrayBuffer())
        )
      : null
  })
}

const countRows = Effect.gen(function* () {
  const sql = yield* SqlClient

  return {
    attachments: (yield* sql`SELECT id FROM attachments`).length,
    messages: (yield* sql`SELECT id FROM messages`).length,
    threads: (yield* sql`SELECT id FROM threads`).length
  }
})

test('stores a plain message to a tagged, mixed-case address', async () => {
  const raw = await fixture('plain')

  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const outcome = yield* receiveMail({
        raw,
        receivedAt,
        recipient: 'Hello+News@Acme.Dev',
        sender,
        trustedAuthenticationHost
      })
      const threads = yield* sql<{ is_read: number; subject: string }>`
        SELECT subject, is_read FROM threads
      `
      const messages = yield* sql<{
        from_address: string
        from_name: string
        is_parsed: number
        mailbox_address: string
        raw_key: string
        state: string
        text: string
      }>`
        SELECT state, is_parsed, raw_key, from_address, from_name, mailbox_address, text
        FROM messages
      `
      const stored = yield* readObject(messages[0]?.raw_key ?? '')

      return { messages, outcome, stored, threads }
    })
  )

  expect(result.outcome._tag).toEqual('Stored')
  expect(result.threads).toEqual([{ is_read: 0, subject: 'Your receipt' }])
  expect(result.messages).toEqual([
    {
      from_address: 'support@stripe.com',
      from_name: 'Stripe',
      is_parsed: 1,
      mailbox_address: 'hello@acme.dev',
      raw_key: expect.stringMatching(/^raw\/hello@acme\.dev\/[0-9a-f]{64}\.eml$/),
      state: 'received',
      text: 'Thanks for your payment.\n'
    }
  ])
  expect(result.stored).toEqual(raw)
})

test('rejects mail to an unknown mailbox and stores nothing', async () => {
  const result = await run(
    Effect.gen(function* () {
      const outcome = yield* receive('plain', 'nobody@acme.dev')
      const store = yield* RawMailStore
      const keys = yield* store.get('raw/nobody@acme.dev/anything')

      return { counts: yield* countRows, keys, outcome }
    })
  )

  expect<unknown>(result).toEqual({
    counts: { attachments: 0, messages: 0, threads: 0 },
    keys: Option.none(),
    outcome: { _tag: 'Rejected', reason: 'No such mailbox: nobody@acme.dev' }
  })
})

test('rejects a recipient that is not an address with the raw string', async () => {
  const outcome = await run(receive('plain', 'not an address'))

  expect<unknown>(outcome).toEqual({
    _tag: 'Rejected',
    reason: 'No such mailbox: not an address'
  })
})

test('rejects mail to an archived mailbox', async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const directory = yield* DirectoryRepository

      yield* directory.applyChanges([
        {
          _tag: 'ArchiveMailbox',
          address: Schema.decodeUnknownSync(EmailAddress)('hello@acme.dev')
        }
      ])

      return yield* receive('plain')
    })
  )

  expect<unknown>(outcome).toEqual({
    _tag: 'Rejected',
    reason: 'No such mailbox: hello@acme.dev'
  })
})

test('a reply joins the thread of the message it answers and reopens it', async () => {
  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const threads = yield* ThreadRepository

      const first = yield* receive('plain')

      if (first._tag !== 'Stored') {
        return yield* Effect.die('expected Stored')
      }

      yield* threads.setFlags(first.threadId, {
        isArchived: true,
        isRead: true
      })

      const reply = yield* receive('reply')
      const rows = yield* sql<{ is_archived: number; is_read: number }>`
        SELECT is_read, is_archived FROM threads
      `

      return { first, reply, rows }
    })
  )

  expect<unknown>(result.reply).toEqual({
    _tag: 'Stored',
    messageId: expect.any(String),
    threadId: result.first._tag === 'Stored' ? result.first.threadId : null
  })
  expect(result.rows).toEqual([{ is_archived: 0, is_read: 0 }])
})

test('the same subject without matching headers starts a new thread', async () => {
  const counts = await run(
    Effect.gen(function* () {
      yield* receive('plain')
      yield* receive('same-subject')

      return yield* countRows
    })
  )

  expect(counts).toEqual({ attachments: 0, messages: 2, threads: 2 })
})

test('the same raw message received twice is stored once', async () => {
  const result = await run(
    Effect.gen(function* () {
      const first = yield* receive('plain')
      const second = yield* receive('plain')

      return { counts: yield* countRows, first, second }
    })
  )

  expect(result.first._tag).toEqual('Stored')
  expect<unknown>(result.second).toEqual({ _tag: 'AlreadyStored' })
  expect(result.counts).toEqual({ attachments: 0, messages: 1, threads: 1 })
})

test('a message without Message-ID or subject is stored every time', async () => {
  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      const first = yield* receive('no-message-id')
      const second = yield* receive('no-message-id')
      const threads = yield* sql<{ subject: string }>`SELECT subject FROM threads`
      const messages = yield* sql<{ rfc_message_id: string | null }>`
        SELECT rfc_message_id FROM messages
      `

      return { first, messages, second, threads }
    })
  )

  expect([result.first._tag, result.second._tag]).toEqual(['Stored', 'Stored'])
  expect(result.messages).toEqual([
    { rfc_message_id: null },
    { rfc_message_id: null }
  ])
  expect(result.threads.map((thread) => thread.subject)).toEqual([
    '(no subject)',
    '(no subject)'
  ])
})

test('a message that cannot be parsed is stored with its raw bytes', async () => {
  const raw = await fixture('malformed')

  // The fixture really fails to parse, so the fallback below is exercised.
  await expect(parseMail(raw, null)).rejects.toThrow()

  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const outcome = yield* receive('malformed')
      const messages = yield* sql<{
        from_address: string
        is_parsed: number
        raw_key: string
        subject: string
        text: string
      }>`SELECT is_parsed, raw_key, from_address, subject, text FROM messages`

      return {
        messages,
        outcome,
        stored: yield* readObject(messages[0]?.raw_key ?? '')
      }
    })
  )

  expect(result.outcome._tag).toEqual('Stored')
  expect(result.messages).toEqual([
    {
      from_address: 'support@stripe.com',
      is_parsed: 0,
      raw_key: expect.stringMatching(/^raw\/hello@acme\.dev\/[0-9a-f]{64}\.eml$/),
      subject: '(no subject)',
      text: ''
    }
  ])
  expect(result.stored).toEqual(raw)
})

test('an HTML message with an attachment stores the attachment bytes', async () => {
  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* receive('html-with-attachment')

      const attachments = yield* sql<{
        content_type: string
        filename: string
        size_in_bytes: number
        storage_key: string
      }>`SELECT filename, content_type, size_in_bytes, storage_key FROM attachments`
      const messages = yield* sql<{ html: string }>`SELECT html FROM messages`

      return {
        attachments,
        bytes: yield* readObject(attachments[0]?.storage_key ?? ''),
        messages
      }
    })
  )

  expect(result.messages).toEqual([
    { html: '<p>Your <b>invoice</b> is attached.</p>' }
  ])
  expect(result.attachments).toEqual([
    {
      content_type: 'application/pdf',
      filename: 'invoice.pdf',
      size_in_bytes: 9,
      storage_key: expect.stringMatching(
        /^attachments\/hello@acme\.dev\/[0-9a-f]{64}\/0$/
      )
    }
  ])
  expect(result.bytes).toEqual(new TextEncoder().encode('Hello PDF'))
})

test('a message with 1,000 attachments keeps the first 100, says it was cut, and stays within the queries of one invocation', async () => {
  const parts = Array.from({ length: 1000 }, (unused, index) =>
    [
      '--boundary',
      `Content-Type: text/plain; name="part-${index}.txt"`,
      `Content-Disposition: attachment; filename="part-${index}.txt"`,
      '',
      `Part ${index}`
    ].join('\r\n')
  )
  const raw = new TextEncoder().encode(
    [
      'From: Stripe <support@stripe.com>',
      'To: hello@acme.dev',
      'Subject: Many parts',
      'Message-ID: <many@stripe.com>',
      'Content-Type: multipart/mixed; boundary="boundary"',
      '',
      '--boundary',
      'Content-Type: text/plain',
      '',
      'See the parts.',
      ...parts,
      '--boundary--',
      ''
    ].join('\r\n')
  )

  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const store = yield* RawMailStore
      const { statements } = yield* countStatements(
        receiveMail({ raw, receivedAt, recipient: 'hello@acme.dev', sender, trustedAuthenticationHost })
      )
      const attachments = yield* sql<{ filename: string }>`
        SELECT filename FROM attachments ORDER BY rowid
      `
      const stored = yield* store.list('attachments/', null, 2000)

      return {
        attachments: attachments.length,
        first: attachments[0]?.filename,
        last: attachments.at(-1)?.filename,
        messages: yield* sql<{ is_truncated: number }>`SELECT is_truncated FROM messages`,
        statements,
        stored: stored.objects.length
      }
    })
  )

  // 112: 12 for the message, 100 for its attachments.
  expect(result.statements).toBeLessThanOrEqual(queriesPerInvocation)
  expect<unknown>({ ...result, statements: undefined }).toEqual({
    attachments: 100,
    first: 'part-0.txt',
    last: 'part-99.txt',
    messages: [{ is_truncated: 1 }],
    statements: undefined,
    stored: 100
  })
})

test('a failing store fails the Effect with StorageError and writes no rows', async () => {
  const raw = await fixture('plain')

  const result = await run(
    Effect.gen(function* () {
      const outcome = yield* Effect.flip(
        receiveMail({
          raw,
          receivedAt,
          recipient: 'hello@acme.dev',
          sender,
          trustedAuthenticationHost
        })
      )

      return { counts: yield* countRows, outcome }
    }),
    failingLayer
  )

  expect(result.outcome).toBeInstanceOf(StorageError)
  expect(result.counts).toEqual({ attachments: 0, messages: 0, threads: 0 })
})

test('stores the SPF, DKIM and DMARC results', async () => {
  const authentication = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* receive('plain')

      const rows = yield* sql<{ authentication_json: string | null }>`
        SELECT authentication_json FROM messages
      `

      return JSON.parse(rows[0]?.authentication_json ?? 'null')
    })
  )

  expect(authentication).toEqual({ dkim: 'pass', dmarc: 'pass', spf: 'pass' })
})

test('stores at most 20 valid Reply-To addresses and shows them on the message', async () => {
  const addresses = Array.from(
    { length: 25 },
    (_, index) => `person${index}@example.com`
  )
  const raw = new TextEncoder().encode(
    [
      'From: noreply@forms.example',
      'To: hello@acme.dev',
      `Reply-To: not-an-address, ${addresses.join(', ')}`,
      'Subject: Contact form',
      'Message-ID: <form-1@forms.example>',
      '',
      'Hello',
      ''
    ].join('\r\n')
  )

  const replyTo = await run(
    Effect.gen(function* () {
      const outcome = yield* receiveMail({
        raw,
        receivedAt,
        recipient: 'hello@acme.dev',
        sender,
        trustedAuthenticationHost
      })

      if (outcome._tag !== 'Stored') {
        return null
      }

      const thread = yield* (yield* ThreadRepository).findThread(outcome.threadId)

      return Option.map(thread, (found) => found.messages[0]?.replyTo)
    })
  )

  expect<unknown>(replyTo).toEqual(Option.some(addresses.slice(0, 20)))
})

test('a message without Authentication-Results has no authentication', async () => {
  const rows = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* receive('reply', 'hello@acme.dev')

      return yield* sql<{ authentication_json: string | null }>`
        SELECT authentication_json FROM messages
      `
    })
  )

  expect(rows).toEqual([{ authentication_json: null }])
})

test('a failing attachment put fails the Effect and a retry stores the message once', async () => {
  const raw = await fixture('html-with-attachment')
  const state = { failAttachments: true }

  const layer = Layer.mergeAll(
    DirectoryRepository.layer,
    ThreadRepository.layer,
    Layer.sync(RawMailStore, () => {
      const objects = new Map<string, Uint8Array>()

      return RawMailStore.of({
        delete: () => Effect.void,
        deleteByPrefix: () => Effect.succeed({ isDone: true }),
        list: () => Effect.succeed({ isTruncated: false, objects: [] }),
        get: () => Effect.succeed(Option.none()),
        put: (key, body) => {
          if (state.failAttachments && key.startsWith('attachments/')) {
            return Effect.fail(new StorageError({ message: 'Storage is down.' }))
          }

          objects.set(key, body)

          return Effect.void
        }
      })
    })
  ).pipe(Layer.provideMerge(TestDatabase))

  const result = await run(
    Effect.gen(function* () {
      const input = {
        raw,
        receivedAt,
        recipient: 'hello@acme.dev',
        sender,
        trustedAuthenticationHost
      }

      const failure = yield* Effect.flip(receiveMail(input))
      const afterFailure = yield* countRows

      state.failAttachments = false

      const retry = yield* receiveMail(input)

      return { afterFailure, failure, retry, afterRetry: yield* countRows }
    }),
    layer
  )

  expect(result.failure).toBeInstanceOf(StorageError)
  expect(result.afterFailure).toEqual({ attachments: 0, messages: 0, threads: 0 })
  expect(result.retry._tag).toEqual('Stored')
  expect(result.afterRetry).toEqual({ attachments: 1, messages: 1, threads: 1 })
})

test('an unusable From address falls back to the envelope sender without its name', async () => {
  const raw = new TextEncoder().encode(
    'From: "Fake Name" <not-an-address>\r\nTo: hello@acme.dev\r\nSubject: Hi\r\nMessage-ID: <from-1@example.com>\r\n\r\nHello.\r\n'
  )

  const rows = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* receiveMail({
        raw,
        receivedAt,
        recipient: 'hello@acme.dev',
        sender,
        trustedAuthenticationHost
      })

      return yield* sql<{ from_address: string; from_name: string | null }>`
        SELECT from_address, from_name FROM messages
      `
    })
  )

  expect(rows).toEqual([{ from_address: 'support@stripe.com', from_name: null }])
})

test('a From address that starts with a dot is still stored, under the envelope sender', async () => {
  const raw = new TextEncoder().encode(
    'From: "Kim" <.kim@acme.dev>\r\nTo: hello@acme.dev\r\nSubject: Hi\r\nMessage-ID: <dot-1@example.com>\r\n\r\nHello.\r\n'
  )

  const rows = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const outcome = yield* receiveMail({
        raw,
        receivedAt,
        recipient: 'hello@acme.dev',
        sender,
        trustedAuthenticationHost
      })

      return {
        outcome: outcome._tag,
        rows: yield* sql<{ from_address: string; from_name: string | null }>`
          SELECT from_address, from_name FROM messages
        `
      }
    })
  )

  expect(rows).toEqual({
    outcome: 'Stored',
    rows: [{ from_address: 'support@stripe.com', from_name: null }]
  })
})
