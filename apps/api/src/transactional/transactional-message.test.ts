import { expect, test } from 'bun:test'
import { EmailAddress } from '@couriercrow/core'
import { Effect, Layer, Logger, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { RawMailStore, RawMailStoreMemory } from '../storage/raw-mail-store'
import { storeBodies } from './transactional-message'

const from = Schema.decodeUnknownSync(EmailAddress)('no-reply@acme.dev')

// A store whose every write takes this long.
type Seconds = `${number} seconds`

const slowStore = (duration: Seconds) =>
  Layer.effect(
    RawMailStore,
    Effect.gen(function* () {
      const memory = yield* RawMailStore

      return RawMailStore.of({
        ...memory,
        put: (key, body) => Effect.sleep(duration).pipe(Effect.andThen(memory.put(key, body)))
      })
    })
  ).pipe(Layer.provide(RawMailStoreMemory))

function storeWithin(duration: Seconds, wait: Seconds) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        storeBodies(from, 'message-1', { html: '<p>Hi</p>', text: 'Hi' })
      )

      yield* TestClock.adjust(wait)

      return fiber.pollUnsafe()
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          slowStore(duration),
          TestClock.layer(),
          // The failure is logged; the log is not what these tests look at.
          Logger.layer([Logger.make(() => undefined)])
        )
      )
    )
  )
}

test('both bodies are written within one 20 second limit', async () => {
  expect<unknown>(await storeWithin('15 seconds', '16 seconds')).toEqual(
    expect.objectContaining({ _tag: 'Success', value: true })
  )
})

test('bodies that are not written within 20 seconds count as not stored', async () => {
  expect<unknown>(await storeWithin('25 seconds', '21 seconds')).toEqual(
    expect.objectContaining({ _tag: 'Success', value: false })
  )
  expect<unknown>(await storeWithin('25 seconds', '19 seconds')).toEqual(undefined)
})
