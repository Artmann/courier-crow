import { expect, test } from 'bun:test'
import { Effect, Option } from 'effect'

import { RawMailStore, RawMailStoreMemory } from './raw-mail-store'

function run<Value, Failure>(
  program: Effect.Effect<Value, Failure, RawMailStore>
): Promise<Value> {
  return Effect.runPromise(program.pipe(Effect.provide(RawMailStoreMemory)))
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

test('stores, reads and deletes objects', async () => {
  const result = await run(
    Effect.gen(function* () {
      const store = yield* RawMailStore

      yield* store.put('raw/1', encode('hello'))

      const first = yield* store.get('raw/1')
      yield* store.delete(['raw/1'])
      const deleted = yield* store.get('raw/1')

      return {
        deleted,
        first: Option.isSome(first)
          ? yield* Effect.promise(() => new Response(first.value).text())
          : null
      }
    })
  )

  expect<unknown>(result).toEqual({ deleted: Option.none(), first: 'hello' })
})

test('deleteByPrefix deletes only keys under the prefix', async () => {
  const result = await run(
    Effect.gen(function* () {
      const store = yield* RawMailStore
      const keys = [
        'raw/hello@acme.dev/1',
        'raw/hello@acme.dev/2',
        'raw/hello@acme.dev.evil.com/1',
        'raw/xhello@acme.dev/1'
      ]

      for (const key of keys) {
        yield* store.put(key, encode(key))
      }

      const first = yield* store.deleteByPrefix('raw/hello@acme.dev/', 1)
      const second = yield* store.deleteByPrefix('raw/hello@acme.dev/', 1)

      const found: Record<string, boolean> = {}

      for (const key of keys) {
        found[key] = Option.isSome(yield* store.get(key))
      }

      return { found, steps: [first, second] }
    })
  )

  expect<unknown>(result).toEqual({
    found: {
      'raw/hello@acme.dev/1': false,
      'raw/hello@acme.dev/2': false,
      'raw/hello@acme.dev.evil.com/1': true,
      'raw/xhello@acme.dev/1': true
    },
    steps: [{ isDone: false }, { isDone: true }]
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
