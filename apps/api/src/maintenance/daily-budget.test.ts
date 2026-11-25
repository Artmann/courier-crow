import { expect, test } from 'bun:test'
import { queriesPerInvocation } from '@couriercrow/core'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { TestClock } from 'effect/testing'

import { countStatements } from '../database/test-database'
import { RawMailStore } from '../storage/raw-mail-store'
import { setupSeries } from '../testing/series-world'
import { dailyQuerySlices } from './daily-budget'
import { expireTransactionalBodies } from './expire-bodies'
import { expireSeriesBodies } from './expire-series-bodies'
import { finishEnrollments } from './finish-enrollments'
import { finishInterruptedSaves } from './finish-interrupted-saves'
import { sweepOrphanParties } from './sweep-orphan-parties'
import { sweepSeriesOrphans } from './sweep-series-orphans'
import { sweepAbandonedUploads } from './sweep-uploads'

const hour = 60 * 60_000
const day = 24 * hour
const now = Date.parse('2027-01-01T03:00:00.000Z')

function before(milliseconds: number): string {
  return new Date(now - milliseconds).toISOString()
}

// More work for every job than one run does.
const backlog = Effect.gen(function* () {
  const sql = yield* SqlClient
  const store = yield* RawMailStore
  const count = 1200
  const numbers = sql.literal(
    `WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < ${count})`
  )

  // Uploads no draft took.
  yield* sql`
    ${numbers}
    INSERT INTO attachments (
      id, message_id, mailbox_address, filename, content_type, size_in_bytes,
      storage_key, uploaded_at
    )
    SELECT 'upload-' || n, '', 'hello@acme.dev', 'a.txt', 'text/plain', 1,
      'attachments/hello@acme.dev/uploads/' || n, ${before(2 * day)}
    FROM numbers
  `
  // Mail apps sent 40 days ago.
  yield* sql`
    ${numbers}
    INSERT INTO transactional_messages (
      id, app_name, idempotency_key, content_hash, from_address, to_address,
      subject, template_name, state, created_at, queued_at
    )
    SELECT 'transactional-' || n, 'shop', 'key-' || n, 'hash', 'hello@acme.dev',
      'kim@example.com', 'Welcome', 'welcome', 'sent', ${before(40 * day)},
      ${before(40 * day)}
    FROM numbers
  `
  // Enrolments that ended 40 days ago, and active ones with nothing left.
  yield* sql`
    ${numbers}
    INSERT INTO enrollments (
      id, app_name, key, series_name, to_address, domain, content_hash, state,
      created_at, ended_at
    )
    SELECT 'ended-' || n, 'shop', 'ended-' || n, 'welcome', 'kim@example.com',
      'acme.dev', 'hash', 'finished', ${before(50 * day)}, ${before(40 * day)}
    FROM numbers
  `
  yield* sql`
    ${numbers}
    INSERT INTO enrollments (
      id, app_name, key, series_name, to_address, domain, content_hash, state,
      created_at
    )
    SELECT 'active-' || n, 'shop', 'active-' || n, 'welcome', 'kim@example.com',
      'acme.dev', 'hash', 'active', ${before(2 * day)}
    FROM numbers
  `
  // Steps and stored files of enrolments that never got their row.
  yield* sql`
    ${numbers}
    INSERT INTO enrollment_steps (
      id, enrollment_id, position, due_at, subject, state, created_at
    )
    SELECT 'orphan-step-' || n, 'orphan-' || n, 1, ${before(2 * day)}, 'Lost',
      'scheduled', ${before(2 * day)}
    FROM numbers
  `

  for (let number = 0; number < count; number++) {
    yield* store.put(`series/acme.dev/orphan-${number}/1.html`, new Uint8Array([1]))
  }

  // Party rows of saves that died before their message row.
  yield* sql`
    ${numbers}
    INSERT INTO message_parties (
      message_id, mailbox_address, address, direction, sent_or_received_at
    )
    SELECT 'lost-' || n, 'hello@acme.dev', 'kim@example.com', 'from',
      ${before(2 * day)}
    FROM numbers
  `
  // Received mail whose save stopped after its message row.
  yield* sql`
    ${numbers}
    INSERT INTO threads (id, mailbox_address, subject, last_message_at)
    SELECT 'thread-' || n, 'hello@acme.dev', 'Hello', ${before(3 * hour)}
    FROM numbers
  `
  yield* sql`
    ${numbers}
    INSERT INTO messages (
      id, thread_id, mailbox_address, state, from_address, to_json, cc_json,
      subject, text, created_at
    )
    SELECT 'interrupted-' || n, 'thread-' || n, 'hello@acme.dev', 'received',
      'kim@example.com', '["hello@acme.dev"]', '[]', 'Hello', 'Hi',
      ${before(2 * hour)}
    FROM numbers
  `
})

test('the slices of the daily run add up to no more than the queries of one invocation', () => {
  const total = Object.values(dailyQuerySlices).reduce((sum, slice) => sum + slice, 0)

  expect(total).toBeLessThanOrEqual(queriesPerInvocation)
})

test('with more work than one day takes, every daily job stays within its slice', async () => {
  const world = await setupSeries()

  const result = await world.run(
    Effect.gen(function* () {
      yield* backlog
      yield* TestClock.setTime(now)

      // In the order the Worker runs them.
      const uploads = yield* countStatements(sweepAbandonedUploads())
      const transactional = yield* countStatements(expireTransactionalBodies())
      const seriesBodies = yield* countStatements(expireSeriesBodies())
      const seriesOrphans = yield* countStatements(sweepSeriesOrphans())
      const enrollments = yield* countStatements(finishEnrollments())
      const parties = yield* countStatements(sweepOrphanParties())
      const saves = yield* countStatements(finishInterruptedSaves())

      return {
        done: {
          enrollments: enrollments.result.finished,
          parties: parties.result.removedParties,
          saves: saves.result.finishedSaves,
          seriesBodies: seriesBodies.result.expiredEnrollments,
          seriesOrphans: seriesOrphans.result,
          transactional: transactional.result.expiredBodies,
          uploads: uploads.result.deletedUploads
        },
        statements: {
          expireSeriesBodies: seriesBodies.statements,
          expireTransactionalBodies: transactional.statements,
          finishEnrollments: enrollments.statements,
          finishInterruptedSaves: saves.statements,
          sweepAbandonedUploads: uploads.statements,
          sweepOrphanParties: parties.statements,
          sweepSeriesOrphans: seriesOrphans.statements
        }
      }
    }).pipe(Effect.provide(TestClock.layer()))
  )

  const overSlice = Object.entries(result.statements).filter(
    ([job, statements]) => statements > dailyQuerySlices[job as keyof typeof dailyQuerySlices]
  )
  const total = Object.values(result.statements).reduce((sum, count) => sum + count, 0)

  expect(overSlice).toEqual([])
  expect(total).toBeLessThanOrEqual(queriesPerInvocation)
  // The worst case of each job, 765 together.
  expect(result.statements).toEqual({
    expireSeriesBodies: 4,
    expireTransactionalBodies: 7,
    finishEnrollments: 1,
    finishInterruptedSaves: 736,
    sweepAbandonedUploads: 1,
    sweepOrphanParties: 1,
    sweepSeriesOrphans: 15
  })

  // Each job did a full day's work, so this is the worst case.
  expect(result.done).toEqual({
    enrollments: 500,
    parties: 500,
    saves: 105,
    seriesBodies: 200,
    seriesOrphans: { bodies: 1000, steps: 500 },
    transactional: 500,
    uploads: 500
  })
})
