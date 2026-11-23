import { expect, test } from 'bun:test'
import { Effect, Exit, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

import { DatabaseTimeout, timed, withDatabaseTimeout } from './database-timeout'

test('a query that takes longer than 10 seconds fails with DatabaseTimeout', async () => {
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.never.pipe(withDatabaseTimeout('listThreads'), Effect.exit)
      )

      yield* TestClock.adjust('9 seconds')
      const early = fiber.pollUnsafe()

      yield* TestClock.adjust('2 seconds')

      return { early, exit: yield* Fiber.join(fiber) }
    }).pipe(Effect.provide(TestClock.layer()))
  )

  expect<unknown>(exit.early).toEqual(undefined)
  expect<unknown>(exit.exit).toEqual(
    Exit.fail(new DatabaseTimeout({ operation: 'listThreads' }))
  )
})

test('timed keeps the result of a query that finishes in time', async () => {
  const findName = timed('findName', (name: string) => Effect.succeed(name))

  expect<unknown>(await Effect.runPromise(findName('Chris'))).toEqual('Chris')
})
