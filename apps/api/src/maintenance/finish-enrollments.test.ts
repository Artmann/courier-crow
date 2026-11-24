import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { onboarding, setupSeries } from '../testing/series-world'
import { finishEnrollments } from './finish-enrollments'

function finishAt(
  world: Awaited<ReturnType<typeof setupSeries>>,
  time: number,
  limit?: number
) {
  return world.run(
    Effect.gen(function* () {
      yield* TestClock.setTime(time)

      return yield* finishEnrollments(limit === undefined ? {} : { limit })
    }).pipe(Effect.provide(TestClock.layer()))
  )
}

test('finishes active enrolments that have no step left to go out, a bounded number per run', async () => {
  const world = await setupSeries()

  for (const key of ['a', 'b', 'c']) {
    await world.enroll({ ...onboarding, key, to: `${key}@example.com` })
  }

  // a: every step is done, but the save that should have finished it died.
  // b: the same. c: a step is still to go out.
  await world.sql(
    (client) => client`
      UPDATE enrollment_steps SET state = 'sent'
      WHERE enrollment_id IN (SELECT id FROM enrollments WHERE key IN ('a', 'b'))
    `
  )

  const time = Date.parse('2026-11-24T03:00:00.000Z')
  const first = await finishAt(world, time, 1)
  const second = await finishAt(world, time)
  const rows = await world.sql(
    (client) => client<{ ended_at: string | null; key: string; state: string }>`
      SELECT key, state, ended_at FROM enrollments ORDER BY key
    `
  )

  expect({ first, rows, second }).toEqual({
    first: { finished: 1 },
    rows: [
      { ended_at: '2026-11-24T03:00:00.000Z', key: 'a', state: 'finished' },
      { ended_at: '2026-11-24T03:00:00.000Z', key: 'b', state: 'finished' },
      { ended_at: null, key: 'c', state: 'active' }
    ],
    second: { finished: 1 }
  })
})
