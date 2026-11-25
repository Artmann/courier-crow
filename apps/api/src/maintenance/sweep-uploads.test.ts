import { expect, test } from 'bun:test'
import { EmailAddress } from '@couriercrow/core'
import { Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { TestClock } from 'effect/testing'

import { DirectoryRepository } from '../database/directory-repository'
import { SendingQueries } from '../database/sending-queries'
import { seedExampleDirectory, TestDatabase } from '../database/test-database'
import { RawMailStore, RawMailStoreMemory } from '../storage/raw-mail-store'
import { sweepAbandonedUploads } from './sweep-uploads'

const hello = Schema.decodeUnknownSync(EmailAddress)('hello@acme.dev')

const layer = Layer.mergeAll(
  DirectoryRepository.layer,
  RawMailStoreMemory,
  SendingQueries.layer
).pipe(Layer.provideMerge(TestDatabase))

type Services = Layer.Success<typeof layer>

function run<Value, Failure>(
  program: Effect.Effect<Value, Failure, Services>
): Promise<Value> {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* seedExampleDirectory

        return yield* program
      }).pipe(Effect.provide(Layer.merge(layer, TestClock.layer())))
    ) as Effect.Effect<Value, Failure, never>
  )
}

const hour = 60 * 60 * 1000
const start = Date.UTC(2026, 10, 24, 3, 0)

// An upload made at this many hours before the start, with its file.
function upload(id: string, hoursBefore: number, messageId = '') {
  return Effect.gen(function* () {
    const sql = yield* SqlClient
    const store = yield* RawMailStore
    const key = `attachments/${hello}/uploads/${id}`

    yield* store.put(key, new Uint8Array([1]))
    yield* sql`
      INSERT INTO attachments (
        id, message_id, mailbox_address, filename, content_type,
        size_in_bytes, storage_key, uploaded_at
      ) VALUES (
        ${id}, ${messageId}, ${hello}, 'a.txt', 'text/plain', 1, ${key},
        ${new Date(start - hoursBefore * hour).toISOString()}
      )
    `
  })
}

const remaining = Effect.gen(function* () {
  const sql = yield* SqlClient
  const store = yield* RawMailStore
  const rows = yield* sql<{ id: string; storage_key: string }>`
    SELECT id, storage_key FROM attachments ORDER BY id
  `
  const files: string[] = []

  for (const row of rows) {
    if (Option.isSome(yield* store.get(row.storage_key))) {
      files.push(row.id)
    }
  }

  return { files, rows: rows.map((row) => row.id) }
})

test('deletes uploads that no message took for more than 24 hours, with their files', async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* TestClock.setTime(start)
      yield* upload('old', 25)
      yield* upload('young', 23)
      yield* draftRow('draft-1')
      yield* upload('taken', 48, 'draft-1')

      const store = yield* RawMailStore
      const swept = yield* sweepAbandonedUploads()
      const oldFile = yield* store.get(`attachments/${hello}/uploads/old`)

      return { oldFile: Option.isSome(oldFile), remaining: yield* remaining, swept }
    })
  )

  expect<unknown>(result).toEqual({
    oldFile: false,
    remaining: { files: ['taken', 'young'], rows: ['taken', 'young'] },
    swept: { deletedUploads: 1 }
  })
})

// A draft row, so attachments that point to it are not orphans.
function draftRow(id: string) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient

    yield* sql`
      INSERT INTO messages (
        id, thread_id, mailbox_address, state, from_address, to_json, cc_json,
        subject, text, created_at
      ) VALUES (
        ${id}, 'thread-1', ${hello}, 'draft', ${hello}, '[]', '[]', 'Draft', '',
        ${new Date(start).toISOString()}
      )
    `
  })
}

test('deletes the attachments of a message that no longer exists after 24 hours, and keeps those of a draft', async () => {
  const result = await run(
    Effect.gen(function* () {
      const store = yield* RawMailStore

      yield* TestClock.setTime(start)
      yield* draftRow('draft-1')
      yield* upload('kept', 48, 'draft-1')
      yield* upload('orphan', 25, 'discarded-draft')
      yield* upload('fresh-orphan', 23, 'discarded-draft')

      const swept = yield* sweepAbandonedUploads()
      const orphanFile = yield* store.get(`attachments/${hello}/uploads/orphan`)

      return {
        orphanFile: Option.isSome(orphanFile),
        remaining: yield* remaining,
        swept
      }
    })
  )

  expect<unknown>(result).toEqual({
    orphanFile: false,
    remaining: { files: ['fresh-orphan', 'kept'], rows: ['fresh-orphan', 'kept'] },
    swept: { deletedUploads: 1 }
  })
})

test('deletes at most 500 uploads in one run', async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* TestClock.setTime(start)

      for (let number = 0; number < 501; number += 1) {
        yield* upload(`old-${String(number).padStart(3, '0')}`, 30)
      }

      const first = yield* sweepAbandonedUploads()
      const between = (yield* remaining).rows
      const second = yield* sweepAbandonedUploads()

      return { between, first, second }
    })
  )

  expect<unknown>(result).toEqual({
    between: ['old-500'],
    first: { deletedUploads: 500 },
    second: { deletedUploads: 1 }
  })
})

test('an upload becomes old enough as the clock moves', async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* TestClock.setTime(start)
      yield* upload('fresh', 0)

      const now = yield* sweepAbandonedUploads()

      yield* TestClock.adjust('24 hours')

      const tomorrow = yield* sweepAbandonedUploads()

      return { now, tomorrow }
    })
  )

  expect<unknown>(result).toEqual({
    now: { deletedUploads: 0 },
    tomorrow: { deletedUploads: 1 }
  })
})
