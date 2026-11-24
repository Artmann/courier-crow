import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { SeriesQueries } from '../database/series-queries'
import { RawMailStore } from '../storage/raw-mail-store'
import { onboarding, setupSeries } from '../testing/series-world'
import { sweepSeriesOrphans } from './sweep-series-orphans'

const hour = 60 * 60_000

// Steps and bodies of an enrolment whose row was never written: the request
// died before its commit point.
async function withOrphan(world: Awaited<ReturnType<typeof setupSeries>>) {
  const made = await world.enroll(onboarding)

  await world.run(
    Effect.gen(function* () {
      const store = yield* RawMailStore

      yield* (yield* SeriesQueries).insertSteps([
        {
          createdAt: new Date().toISOString(),
          dueAt: new Date().toISOString(),
          enrollmentId: 'orphan',
          id: 'orphan-step',
          position: 1,
          state: 'scheduled',
          subject: 'Lost'
        }
      ])
      yield* store.put('series/acme.dev/orphan/1.html', new TextEncoder().encode('x'))
      yield* store.put('series/acme.dev/orphan/1.txt', new TextEncoder().encode('x'))
    })
  )

  return String(made.body.id)
}

function sweepAt(world: Awaited<ReturnType<typeof setupSeries>>, time: number) {
  return world.run(
    Effect.gen(function* () {
      yield* TestClock.setTime(time)

      return yield* sweepSeriesOrphans()
    }).pipe(Effect.provide(TestClock.layer()))
  )
}

test('removes the steps and bodies of enrolments that never got a row, after 24 hours', async () => {
  const world = await setupSeries()
  const kept = await withOrphan(world)
  const state = async () => ({
    bodies: [
      await world.stored('series/acme.dev/orphan/1.html'),
      await world.stored(`series/acme.dev/${kept}/1.html`)
    ],
    steps: (await world.steps()).map((step) => String(step.enrollment_id))
  })

  expect(await sweepAt(world, Date.now() + hour)).toEqual({ bodies: 0, steps: 0 })
  expect((await state()).bodies).toEqual(['x', '<p>Welcome</p>'])

  expect(await sweepAt(world, Date.now() + 25 * hour)).toEqual({ bodies: 2, steps: 1 })
  expect(await state()).toEqual({
    bodies: [null, '<p>Welcome</p>'],
    steps: [kept, kept, kept]
  })
})
