import { expect, test } from 'bun:test'

import { chris, onboarding, sam, setupSeries } from '../testing/series-world'

const forbidden = {
  body: {
    message:
      'You cannot view the log of shop. Ask the owner to add you to its viewers in mail.config.ts.'
  },
  status: 403
}

async function withEnrollments() {
  const world = await setupSeries()
  const kim = await world.enroll(onboarding)
  const lee = await world.enroll({ ...onboarding, key: 'onboarding-lee', to: 'lee@example.com' })

  // Kim's enrolment is older.
  await world.sql(
    (client) => client`
      UPDATE enrollments SET created_at = '2026-11-01T00:00:00.000Z'
      WHERE key = 'onboarding-kim'
    `
  )

  return { ...world, kim: String(kim.body.id), lee: String(lee.body.id) }
}

test('a viewer lists the enrolments of an app, newest first, with the next step time', async () => {
  const { json, kim, lee, sql } = await withEnrollments()

  await sql(
    (client) => client`
      UPDATE enrollment_steps SET state = 'sent' WHERE enrollment_id = ${kim} AND position = 1
    `
  )

  const answer = await json(chris, 'GET', '/api/apps/shop/enrollments')
  const listed = answer.body.enrollments as Record<string, unknown>[]
  const kimSteps = await json(chris, 'GET', `/api/apps/shop/enrollments/${kim}`)

  expect(answer.status).toEqual(200)
  expect(listed.map((entry) => [entry.id, entry.key, entry.to, entry.series, entry.state])).toEqual([
    [lee, 'onboarding-lee', 'lee@example.com', 'onboarding', 'active'],
    [kim, 'onboarding-kim', 'kim@example.com', 'onboarding', 'active']
  ])
  expect(listed[1]?.nextStepAt).toEqual(
    (kimSteps.body.steps as { dueAt: string }[])[1]?.dueAt
  )
  expect(answer.body.nextCursor).toEqual(null)
})

test('the list filters by state and pages by 50', async () => {
  const world = await setupSeries()

  for (let index = 0; index < 51; index++) {
    await world.enroll({ ...onboarding, key: `key-${index}`, to: `person${index}@example.com` })
  }

  await world.json({ _tag: 'SendingApp', name: 'shop' }, 'DELETE', '/api/series/enrollments/key-7')

  const first = await world.json(chris, 'GET', '/api/apps/shop/enrollments')
  const second = await world.json(
    chris,
    'GET',
    `/api/apps/shop/enrollments?cursor=${encodeURIComponent(String(first.body.nextCursor))}`
  )
  const cancelled = await world.json(chris, 'GET', '/api/apps/shop/enrollments?state=cancelled')

  expect([
    (first.body.enrollments as unknown[]).length,
    (second.body.enrollments as unknown[]).length,
    second.body.nextCursor
  ]).toEqual([50, 1, null])
  expect((cancelled.body.enrollments as { key: string; nextStepAt: unknown }[]).map((entry) => [entry.key, entry.nextStepAt])).toEqual([
    ['key-7', null]
  ])
})

test('the details show each step with its stored content, and say when it is no longer kept', async () => {
  const { json, kim, sql } = await withEnrollments()
  const details = await json(chris, 'GET', `/api/apps/shop/enrollments/${kim}`)

  expect(details.status).toEqual(200)
  expect(details.body.isBodyExpired).toEqual(false)
  expect(
    (details.body.steps as Record<string, unknown>[]).map((step) => [
      step.position,
      step.subject,
      step.state,
      step.html,
      step.text
    ])
  ).toEqual([
    [1, 'Welcome', 'scheduled', '<p>Welcome</p>', 'Welcome'],
    [2, 'Three tips', 'scheduled', '<p>Tips</p>', 'Tips'],
    [3, 'How is it going?', 'scheduled', '', 'Check-in']
  ])

  await sql((client) => client`UPDATE enrollments SET body_expired = 1 WHERE id = ${kim}`)

  const expired = await json(chris, 'GET', `/api/apps/shop/enrollments/${kim}`)

  expect(expired.body.isBodyExpired).toEqual(true)
  expect(
    (expired.body.steps as Record<string, unknown>[]).map((step) => [step.html, step.text])
  ).toEqual([
    [null, null],
    [null, null],
    [null, null]
  ])
})

test('only viewers see the enrolments and suppressions of an app', async () => {
  const { json, kim } = await withEnrollments()
  const gone = { body: { message: 'This app does not exist. Check mail.config.ts.' }, status: 404 }

  expect([
    await json(sam, 'GET', '/api/apps/shop/enrollments'),
    await json(sam, 'GET', `/api/apps/shop/enrollments/${kim}`),
    await json(sam, 'GET', '/api/apps/shop/suppressions'),
    await json(sam, 'DELETE', '/api/apps/shop/suppressions/kim%40example.com'),
    await json(chris, 'GET', '/api/apps/nope/enrollments'),
    await json(chris, 'GET', '/api/apps/blog/enrollments/unknown')
  ]).toEqual([
    forbidden,
    forbidden,
    forbidden,
    forbidden,
    gone,
    {
      body: {
        message:
          'You cannot view the log of blog. Ask the owner to add you to its viewers in mail.config.ts.'
      },
      status: 403
    }
  ])
  expect(await json(chris, 'GET', '/api/apps/shop/enrollments/unknown')).toEqual({
    body: { message: 'This enrolment does not exist. Check the link.' },
    status: 404
  })
})

test('a viewer lists the unsubscribed addresses and allows one again, which is logged with who did it', async () => {
  const { json, sql } = await withEnrollments()

  await sql(
    (client) => client`
      INSERT INTO suppressions (app_name, address, reason, created_at) VALUES
        ('shop', 'kim@example.com', 'unsubscribed', '2026-11-01T00:00:00.000Z'),
        ('shop', 'lee@example.com', 'unsubscribed', '2026-11-02T00:00:00.000Z'),
        ('blog', 'kim@example.com', 'unsubscribed', '2026-11-03T00:00:00.000Z')
    `
  )

  expect(await json(chris, 'GET', '/api/apps/shop/suppressions')).toEqual({
    body: {
      nextCursor: null,
      suppressions: [
        { address: 'lee@example.com', createdAt: '2026-11-02T00:00:00.000Z', reason: 'unsubscribed' },
        { address: 'kim@example.com', createdAt: '2026-11-01T00:00:00.000Z', reason: 'unsubscribed' }
      ]
    },
    status: 200
  })

  const removed = await json(chris, 'DELETE', '/api/apps/shop/suppressions/Kim%40Example.com')
  const again = await json(chris, 'DELETE', '/api/apps/shop/suppressions/kim%40example.com')

  expect<unknown>([removed, again]).toEqual([
    { body: null, status: 204 },
    { body: null, status: 204 }
  ])
  expect(
    await sql((client) => client`SELECT app_name, address FROM suppressions ORDER BY app_name, address`)
  ).toEqual([
    { address: 'kim@example.com', app_name: 'blog' },
    { address: 'lee@example.com', app_name: 'shop' }
  ])
  expect(
    await sql(
      (client) => client`SELECT app_name, address, removed_by FROM suppression_removals`
    )
  ).toEqual([{ address: 'kim@example.com', app_name: 'shop', removed_by: 'chris@example.com' }])
})

test('allowing an address again lets a new enrolment send', async () => {
  const { enroll, json, sql } = await withEnrollments()

  await sql(
    (client) => client`
      INSERT INTO suppressions (app_name, address, reason, created_at)
      VALUES ('shop', 'max@example.com', 'unsubscribed', '2026-11-01T00:00:00.000Z')
    `
  )
  await json(chris, 'DELETE', '/api/apps/shop/suppressions/max%40example.com')

  expect((await enroll({ ...onboarding, key: 'max', to: 'max@example.com' })).body.state).toEqual(
    'active'
  )
})

test('stored addresses that today\'s pattern refuses are listed as stored, and can be allowed again', async () => {
  const { enroll, json, sql } = await setupSeries()
  const made = await enroll(onboarding)

  await sql(
    (client) => client`UPDATE enrollments SET to_address = '.kim@example.com' WHERE id = ${String(made.body.id)}`
  )
  await sql(
    (client) => client`
      INSERT INTO suppressions (app_name, address, reason, created_at)
      VALUES ('shop', 'old..style@example.com', 'unsubscribed', '2026-11-01T00:00:00.000Z')
    `
  )

  const listed = await json(chris, 'GET', '/api/apps/shop/enrollments')
  const details = await json(chris, 'GET', `/api/apps/shop/enrollments/${String(made.body.id)}`)
  const suppressions = await json(chris, 'GET', '/api/apps/shop/suppressions')

  expect([
    (listed.body.enrollments as { to: string }[]).map((entry) => entry.to),
    details.body.to,
    (suppressions.body.suppressions as { address: string }[]).map((entry) => entry.address)
  ]).toEqual([['.kim@example.com'], '.kim@example.com', ['old..style@example.com']])

  // Allowed again by the address as it is listed, in any case.
  await json(chris, 'DELETE', '/api/apps/shop/suppressions/Old..Style%40Example.com')

  expect(await sql((client) => client`SELECT address FROM suppressions`)).toEqual([])
})

test('a suppression list pages by 50', async () => {
  const { json, sql } = await withEnrollments()

  for (let index = 0; index < 51; index++) {
    await sql(
      (client) => client`
        INSERT INTO suppressions (app_name, address, reason, created_at)
        VALUES ('shop', ${`p${index}@example.com`}, 'unsubscribed', '2026-11-01T00:00:00.000Z')
      `
    )
  }

  const first = await json(chris, 'GET', '/api/apps/shop/suppressions')
  const second = await json(
    chris,
    'GET',
    `/api/apps/shop/suppressions?cursor=${encodeURIComponent(String(first.body.nextCursor))}`
  )

  expect([
    (first.body.suppressions as unknown[]).length,
    (second.body.suppressions as unknown[]).length,
    second.body.nextCursor
  ]).toEqual([50, 1, null])
})
