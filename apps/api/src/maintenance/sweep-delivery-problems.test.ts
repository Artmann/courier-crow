import { expect, test } from 'bun:test'
import type { EmailAddress } from '@couriercrow/core'
import { Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { TestClock } from 'effect/testing'

import { DeliveryProblemQueries } from '../database/delivery-problem-queries'
import { TestDatabase } from '../database/test-database'
import { sweepDeliveryProblems } from './sweep-delivery-problems'

test('removes problems that had no message for a day', async () => {
  const result = await Effect.gen(function* () {
    const queries = yield* DeliveryProblemQueries
    const sql = yield* SqlClient

    yield* TestClock.setTime(new Date('2026-12-27T10:00:00.000Z').getTime())

    for (const occurredAt of ['2026-12-26T10:00:00.000Z', '2026-12-26T10:00:01.000Z']) {
      yield* queries.record({
        detail: null,
        isPermanent: false,
        kind: 'bounced',
        occurredAt,
        providerMessageId: `<${occurredAt}@acme.dev>`,
        recipient: 'anna@example.com' as EmailAddress
      })
    }

    return {
      swept: yield* sweepDeliveryProblems(),
      stays: yield* sql`SELECT occurred_at FROM delivery_problems`
    }
  }).pipe(
    Effect.provide(DeliveryProblemQueries.layer.pipe(Layer.provideMerge(TestDatabase))),
    Effect.provide(TestClock.layer()),
    Effect.runPromise
  )

  expect(result).toEqual({
    stays: [{ occurred_at: '2026-12-26T10:00:01.000Z' }],
    swept: { removedProblems: 1 }
  })
})
