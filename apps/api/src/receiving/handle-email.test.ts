import { expect, spyOn, test } from 'bun:test'
import { Effect, Layer, ManagedRuntime, Option } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'

import { DirectoryRepository } from '../database/directory-repository'
import { SeriesQueries } from '../database/series-queries'
import { seedExampleDirectory, TestDatabase } from '../database/test-database'
import { ThreadRepository } from '../database/thread-repository'
import { RawMailStore, RawMailStoreMemory, StorageError } from '../storage/raw-mail-store'
import { handleEmail, maxMailBytes } from './handle-email'
import type { IncomingEmail } from './handle-email'

const failingStore = Layer.succeed(
  RawMailStore,
  RawMailStore.of({
    delete: () => Effect.void,
    deleteByPrefix: () => Effect.succeed({ isDone: true }),
    list: () => Effect.succeed({ isTruncated: false, objects: [] }),
    get: () => Effect.succeed(Option.none()),
    put: () => Effect.fail(new StorageError({ message: 'The bucket is down.' }))
  })
)

function layerWith(store: Layer.Layer<RawMailStore>) {
  return Layer.mergeAll(
    DirectoryRepository.layer,
    SeriesQueries.layer,
    store,
    ThreadRepository.layer
  ).pipe(Layer.provideMerge(TestDatabase))
}

async function setup(store: Layer.Layer<RawMailStore> = RawMailStoreMemory) {
  const runtime = ManagedRuntime.make(layerWith(store))

  await runtime.runPromise(seedExampleDirectory)

  return {
    countMessages: () =>
      runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient

          return (yield* sql`SELECT id FROM messages`).length
        })
      ),
    runtime
  }
}

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    pull(controller) {
      const chunk = chunks.shift()

      if (chunk === undefined) {
        controller.close()
      } else {
        controller.enqueue(chunk)
      }
    }
  })
}

async function plain(): Promise<Uint8Array> {
  return new Uint8Array(
    await Bun.file(
      new URL('./fixtures/plain.eml', import.meta.url)
    ).arrayBuffer()
  )
}

async function messageTo(
  recipient: string,
  overrides: Partial<IncomingEmail> = {}
) {
  const raw = await plain()
  const rejections: string[] = []

  const message: IncomingEmail = {
    from: 'support@stripe.com',
    raw: streamOf(raw),
    rawSize: raw.byteLength,
    setReject: (reason) => {
      rejections.push(reason)
    },
    to: recipient,
    ...overrides
  }

  return { message, rejections }
}

const tooLarge = 'Message is larger than 25 MiB'
const options = { trustedAuthenticationHost: 'mx.cloudflare.net' }

test('a message that is stored is not rejected', async () => {
  const { countMessages, runtime } = await setup()
  const { message, rejections } = await messageTo('hello@acme.dev')

  await handleEmail(message, { ...options, runtime })

  expect({ messages: await countMessages(), rejections }).toEqual({
    messages: 1,
    rejections: []
  })
})

test('a message to an unknown mailbox is rejected', async () => {
  const { countMessages, runtime } = await setup()
  const { message, rejections } = await messageTo('nobody@acme.dev')

  await handleEmail(message, { ...options, runtime })

  expect({ messages: await countMessages(), rejections }).toEqual({
    messages: 0,
    rejections: ['No such mailbox: nobody@acme.dev']
  })
})

test('a message that is over 25 MiB by its size is rejected unread', async () => {
  const { countMessages, runtime } = await setup()
  let isRead = false
  const { message, rejections } = await messageTo('hello@acme.dev', {
    raw: new ReadableStream(
      {
        pull(controller) {
          isRead = true
          controller.close()
        }
      },
      { highWaterMark: 0 }
    ),
    rawSize: maxMailBytes + 1
  })

  await handleEmail(message, { ...options, runtime })

  expect({ isRead, messages: await countMessages(), rejections }).toEqual({
    isRead: false,
    messages: 0,
    rejections: [tooLarge]
  })
})

test('a stream over 25 MiB is rejected even when rawSize is small', async () => {
  const { countMessages, runtime } = await setup()
  const chunk = new Uint8Array(1024 * 1024)
  const { message, rejections } = await messageTo('hello@acme.dev', {
    raw: streamOf(...Array.from({ length: 26 }, () => chunk)),
    rawSize: 100
  })

  await handleEmail(message, { ...options, runtime })

  expect({ messages: await countMessages(), rejections }).toEqual({
    messages: 0,
    rejections: [tooLarge]
  })
})

test('a storage failure throws so the delivery is not acknowledged', async () => {
  const { countMessages, runtime } = await setup(failingStore)
  const { message, rejections } = await messageTo('hello@acme.dev')
  const log = spyOn(console, 'error').mockImplementation(() => undefined)

  try {
    await expect(handleEmail(message, { ...options, runtime })).rejects.toThrow()

    expect(log).toHaveBeenCalledTimes(1)
  } finally {
    log.mockRestore()
  }

  expect({ messages: await countMessages(), rejections }).toEqual({
    messages: 0,
    rejections: []
  })
})

test('a failing setReject throws so the delivery is not acknowledged', async () => {
  const { runtime } = await setup()
  const { message } = await messageTo('nobody@acme.dev', {
    setReject: () => {
      throw new Error('Cannot reject.')
    }
  })
  const log = spyOn(console, 'error').mockImplementation(() => undefined)

  try {
    await expect(handleEmail(message, { ...options, runtime })).rejects.toThrow(
      'Cannot reject.'
    )
  } finally {
    log.mockRestore()
  }
})

test('a stream that cannot be cancelled is still rejected as too large', async () => {
  const { runtime } = await setup()
  const chunk = new Uint8Array(1024 * 1024)
  let sent = 0
  const { message, rejections } = await messageTo('hello@acme.dev', {
    raw: new ReadableStream({
      cancel() {
        throw new Error('Cannot cancel.')
      },
      pull(controller) {
        sent += 1
        controller.enqueue(chunk)
      }
    }),
    rawSize: 100
  })

  await handleEmail(message, { ...options, runtime })

  expect({ isStopped: sent <= 27, rejections }).toEqual({
    isStopped: true,
    rejections: [tooLarge]
  })
})

test('a message of exactly 25 MiB is accepted', async () => {
  const { countMessages, runtime } = await setup()
  const head = new TextEncoder().encode(
    'From: support@stripe.com\r\nTo: hello@acme.dev\r\nSubject: Big\r\nMessage-ID: <big@stripe.com>\r\n\r\n'
  )
  const body = new Uint8Array(maxMailBytes).fill(97)

  body.set(head, 0)

  const { message, rejections } = await messageTo('hello@acme.dev', {
    raw: streamOf(body.subarray(0, 1000), body.subarray(1000)),
    rawSize: maxMailBytes
  })

  await handleEmail(message, { ...options, runtime })

  expect({ messages: await countMessages(), rejections }).toEqual({
    messages: 1,
    rejections: []
  })
})
