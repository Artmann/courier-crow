import { expect, test } from 'bun:test'
import { Effect, Option } from 'effect'

import { RawMailStore, RawMailStoreMemory } from './raw-mail-store'

function run<A, E>(
  program: Effect.Effect<A, E, RawMailStore>
): Promise<A> {
  return Effect.runPromise(program.pipe(Effect.provide(RawMailStoreMemory)))
}

test('stores, reads and deletes objects', async () => {
  const result = await run(
    Effect.gen(function* () {
      const store = yield* RawMailStore

      yield* store.put('raw/1', new TextEncoder().encode('hello'))
      yield* store.put('raw/2', new Response('streamed').body as ReadableStream)

      const first = yield* store.get('raw/1')
      const second = yield* store.get('raw/2')
      yield* store.delete(['raw/1'])
      const deleted = yield* store.get('raw/1')

      return {
        deleted,
        first: Option.isSome(first)
          ? yield* Effect.promise(() => new Response(first.value).text())
          : null,
        second: Option.isSome(second)
          ? yield* Effect.promise(() => new Response(second.value).text())
          : null
      }
    })
  )

  expect<unknown>(result).toEqual({
    deleted: Option.none(),
    first: 'hello',
    second: 'streamed'
  })
})

test('every layer build starts with an empty store', async () => {
  const first = await run(
    Effect.gen(function* () {
      const store = yield* RawMailStore

      yield* store.put('raw/1', new Uint8Array([1]))
    })
  )
  const second = await run(
    Effect.gen(function* () {
      return yield* (yield* RawMailStore).get('raw/1')
    })
  )

  expect<unknown>([first, second]).toEqual([undefined, Option.none()])
})
