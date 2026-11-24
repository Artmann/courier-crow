import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { onboarding, setupSeries, shop } from '../testing/series-world'
import { expireSeriesBodies } from './expire-series-bodies'

test('deletes the bodies of enrolments that ended more than 30 days ago, and keeps the rows', async () => {
  const world = await setupSeries()
  const ended = await world.enroll(onboarding)
  const active = await world.enroll({ ...onboarding, key: 'active', to: 'lee@example.com' })
  const recent = await world.enroll({ ...onboarding, key: 'recent', to: 'max@example.com' })
  const endedId = String(ended.body.id)

  await world.json(shop, 'DELETE', '/api/series/enrollments/onboarding-kim')
  await world.json(shop, 'DELETE', '/api/series/enrollments/recent')
  await world.sql(
    (client) => client`
      UPDATE enrollments SET ended_at = '2026-10-01T00:00:00.000Z' WHERE id = ${endedId}
    `
  )
  await world.sql(
    (client) => client`
      UPDATE enrollments SET ended_at = '2026-11-20T00:00:00.000Z' WHERE key = 'recent'
    `
  )

  const run = () =>
    world.run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-11-24T00:00:00.000Z'))

        return yield* expireSeriesBodies()
      }).pipe(Effect.provide(TestClock.layer()))
    )

  expect(await run()).toEqual({ expiredEnrollments: 1 })
  expect(await run()).toEqual({ expiredEnrollments: 0 })
  expect(
    await world.sql(
      (client) => client<{ body_expired: number; key: string }>`
        SELECT key, body_expired FROM enrollments ORDER BY key
      `
    )
  ).toEqual([
    { body_expired: 0, key: 'active' },
    { body_expired: 1, key: 'onboarding-kim' },
    { body_expired: 0, key: 'recent' }
  ])
  expect([
    await world.stored(`series/acme.dev/${endedId}/1.html`),
    await world.stored(`series/acme.dev/${endedId}/3.txt`),
    await world.stored(`series/acme.dev/${String(active.body.id)}/1.html`),
    await world.stored(`series/acme.dev/${String(recent.body.id)}/1.html`)
  ]).toEqual([null, null, '<p>Welcome</p>', '<p>Welcome</p>'])
})
