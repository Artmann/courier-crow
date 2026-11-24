import { expect, test } from 'bun:test'
import { Effect, Layer, Option } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { TestClock } from 'effect/testing'

import { TestDatabase } from '../database/test-database'
import { TransactionalQueries } from '../database/transactional-queries'
import { RawMailStore, RawMailStoreMemory } from '../storage/raw-mail-store'
import { expireTransactionalBodies } from './expire-bodies'

const layer = Layer.mergeAll(RawMailStoreMemory, TransactionalQueries.layer).pipe(
  Layer.provideMerge(TestDatabase)
)

type Services = Layer.Success<typeof layer>

function run<Value, Failure>(
  program: Effect.Effect<Value, Failure, Services>
): Promise<Value> {
  return Effect.runPromise(
    Effect.scoped(
      program.pipe(Effect.provide(Layer.merge(layer, TestClock.layer())))
    ) as Effect.Effect<Value, Failure, never>
  )
}

const day = 24 * 60 * 60 * 1000
const start = Date.UTC(2026, 10, 24, 3, 0)

// A message an app sent this many days before the start, with its bodies.
function message(id: string, daysBefore: number) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient
    const store = yield* RawMailStore
    const createdAt = new Date(start - daysBefore * day).toISOString()

    yield* store.put(`transactional/acme.dev/${id}.html`, new Uint8Array([1]))
    yield* store.put(`transactional/acme.dev/${id}.txt`, new Uint8Array([1]))
    yield* sql`
      INSERT INTO transactional_messages (
        id, app_name, idempotency_key, content_hash, from_address, to_address,
        subject, template_name, state, created_at, queued_at
      ) VALUES (
        ${id}, 'shop', ${id}, 'hash', 'no-reply@acme.dev', 'kim@example.com',
        'Welcome', 'welcome', 'sent', ${createdAt}, ${createdAt}
      )
    `
  })
}

const remaining = Effect.gen(function* () {
  const sql = yield* SqlClient
  const store = yield* RawMailStore
  const rows = yield* sql<{ body_expired: number; id: string }>`
    SELECT id, body_expired FROM transactional_messages ORDER BY id
  `
  const bodies: string[] = []

  for (const row of rows) {
    for (const extension of ['html', 'txt']) {
      if (Option.isSome(yield* store.get(`transactional/acme.dev/${row.id}.${extension}`))) {
        bodies.push(`${row.id}.${extension}`)
      }
    }
  }

  return {
    bodies,
    expired: rows.filter((row) => row.body_expired === 1).map((row) => row.id)
  }
})

test('deletes the bodies of messages older than 30 days and keeps the rows', async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* TestClock.setTime(start)
      yield* message('old', 31)
      yield* message('young', 29)

      const expired = yield* expireTransactionalBodies()

      return { expired, remaining: yield* remaining }
    })
  )

  expect(result).toEqual({
    expired: { expiredBodies: 1 },
    remaining: { bodies: ['young.html', 'young.txt'], expired: ['old'] }
  })
})

test('bodies written again by a retry are kept 30 days from that write', async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* TestClock.setTime(start)
      yield* message('retried', 40)
      yield* (yield* TransactionalQueries).markBodiesStored(
        'retried',
        new Date(start - day).toISOString()
      )

      const expired = yield* expireTransactionalBodies()

      return { expired, remaining: yield* remaining }
    })
  )

  expect(result).toEqual({
    expired: { expiredBodies: 0 },
    remaining: { bodies: ['retried.html', 'retried.txt'], expired: [] }
  })
})

test('a retry that writes the bodies after the run found them is not marked expired', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* TransactionalQueries
      const cutoff = new Date(start - 30 * day).toISOString()

      yield* TestClock.setTime(start)
      yield* message('raced', 40)

      const found = yield* queries.findExpiringBodies(cutoff, 500)

      // The retry writes the bodies and marks them kept in between.
      yield* queries.markBodiesStored('raced', new Date(start).toISOString())
      yield* queries.markBodiesExpired(
        found.map((row) => row.id),
        cutoff
      )

      return yield* remaining
    })
  )

  expect(result.expired).toEqual([])
})

test('expires at most 500 messages in one run, and none twice', async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* TestClock.setTime(start)

      for (let number = 0; number < 501; number += 1) {
        yield* message(`old-${String(number).padStart(3, '0')}`, 40)
      }

      const first = yield* expireTransactionalBodies()
      const second = yield* expireTransactionalBodies()
      const third = yield* expireTransactionalBodies()

      return { first, remaining: (yield* remaining).bodies, second, third }
    })
  )

  expect(result).toEqual({
    first: { expiredBodies: 500 },
    remaining: [],
    second: { expiredBodies: 1 },
    third: { expiredBodies: 0 }
  })
})
