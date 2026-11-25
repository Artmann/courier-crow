import { expect, test } from 'bun:test'
import { EmailAddress } from '@couriercrow/core'
import { Effect, Layer, Option, Schema } from 'effect'

import { TestDatabase } from './test-database'
import { TransactionalQueries } from './transactional-queries'

const layer = TransactionalQueries.layer.pipe(Layer.provideMerge(TestDatabase))
const decodeEmail = Schema.decodeUnknownSync(EmailAddress)

function run<Value, Failure>(
  program: Effect.Effect<Value, Failure, TransactionalQueries>
): Promise<Value> {
  return Effect.runPromise(
    Effect.scoped(program.pipe(Effect.provide(layer))) as Effect.Effect<
      Value,
      Failure,
      never
    >
  )
}

const first = '2026-11-24T10:00:00.000Z'
const later = '2026-11-24T10:10:00.000Z'

// A message claimed at `first`, given up as stuck, then claimed again at
// `later` by a retry.
const claimedTwice = Effect.gen(function* () {
  const queries = yield* TransactionalQueries

  yield* queries.claim({
    appName: 'shop',
    contentHash: 'hash',
    from: decodeEmail('no-reply@acme.dev'),
    id: 'message-1',
    idempotencyKey: 'key',
    queuedAt: first,
    replyTo: null,
    subject: 'Welcome',
    templateName: 'welcome',
    to: decodeEmail('kim@example.com')
  })
  yield* queries.giveUp('message-1', later, 'the send did not finish')
  yield* queries.reclaim('message-1', true, later)

  return queries
})

const state = (queries: TransactionalQueries['Service']) =>
  queries.findById('message-1').pipe(
    Effect.map((found) =>
      Option.map(found, (row) => ({
        failureReason: row.failureReason,
        queuedAt: row.queuedAt,
        state: row.state
      }))
    )
  )

test('an outcome of an earlier claim does not overwrite a later attempt', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* claimedTwice

      yield* queries.markSent('message-1', '<late@provider>', later, first)
      yield* queries.markFailed('message-1', 'too late', false, first)

      return yield* state(queries)
    })
  )

  expect(result).toEqual(
    Option.some({
      failureReason: 'the send did not finish',
      queuedAt: later,
      state: 'queued'
    })
  )
})

test('the outcome of the current claim is saved', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* claimedTwice

      yield* queries.markSent('message-1', '<now@provider>', later, later)

      return yield* state(queries)
    })
  )

  expect(result).toEqual(
    Option.some({ failureReason: null, queuedAt: later, state: 'sent' })
  )
})
