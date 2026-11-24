import { expect, test } from 'bun:test'
import { Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { TestClock } from 'effect/testing'

import { ContactQueries } from '../database/contact-queries'
import { TestDatabase } from '../database/test-database'
import { sweepOrphanParties } from './sweep-orphan-parties'

const layer = ContactQueries.layer.pipe(Layer.provideMerge(TestDatabase))

const hour = 60 * 60 * 1000
const start = Date.UTC(2026, 10, 24, 3, 0)

function hoursAgo(hours: number): string {
  return new Date(start - hours * hour).toISOString()
}

test('removes party rows whose message was never saved once they are a day old, a bounded number per run', async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* SqlClient

        yield* TestClock.setTime(start)
        yield* sql`
          INSERT INTO messages (
            id, thread_id, mailbox_address, state, from_address, to_json, cc_json,
            subject, text, created_at, sent_at
          ) VALUES (
            'kept', 't1', 'hello@acme.dev', 'sent', 'hello@acme.dev',
            '["ada@outside.com"]', '[]', 'Hello', 'Hi.', ${hoursAgo(48)}, ${hoursAgo(48)}
          )
        `

        for (const [id, hours] of [
          ['kept', 48],
          ['gone-1', 30],
          ['gone-2', 25],
          ['recent', 2]
        ] as const) {
          yield* sql`
            INSERT INTO message_parties (
              message_id, mailbox_address, address, name, direction, sent_or_received_at, counts
            ) VALUES (
              ${id}, 'hello@acme.dev', 'ada@outside.com', NULL, 'to', ${hoursAgo(hours)}, 1
            )
          `
        }

        const first = yield* sweepOrphanParties({ limit: 1 })
        const second = yield* sweepOrphanParties()
        const left = yield* sql<{ message_id: string }>`
          SELECT message_id FROM message_parties ORDER BY message_id
        `

        return { first, left, second }
      }).pipe(Effect.provide(Layer.merge(layer, TestClock.layer())))
    )
  )

  expect(result).toEqual({
    first: { removedParties: 1 },
    left: [{ message_id: 'kept' }, { message_id: 'recent' }],
    second: { removedParties: 1 }
  })
})
