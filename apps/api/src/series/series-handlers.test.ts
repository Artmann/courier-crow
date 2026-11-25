import { expect, test } from 'bun:test'

import { blog, chris, onboarding, setupSeries, shop } from '../testing/series-world'

const minute = 60_000
const day = 24 * 60 * minute

function stepAnswer(position: number, subject: string, state = 'scheduled') {
  return {
    dueAt: expect.any(String),
    failureReason: null,
    isOutcomeUncertain: false,
    notice: null,
    position,
    sentAt: null,
    state,
    subject
  }
}

const enrolled = {
  createdAt: expect.any(String),
  id: expect.any(String),
  key: 'onboarding-kim',
  series: 'onboarding',
  state: 'active',
  steps: [
    stepAnswer(1, 'Welcome'),
    stepAnswer(2, 'Three tips'),
    stepAnswer(3, 'How is it going?')
  ],
  to: 'kim@example.com'
}

test('an app enrols a person: the rows, the due times and the stored bodies', async () => {
  const { enroll, enrollments, steps, stored } = await setupSeries()
  const answer = await enroll(onboarding)

  expect(answer).toEqual({ body: enrolled, status: 200 })

  const id = String(answer.body.id)
  const createdAt = Date.parse(String(answer.body.createdAt))
  const dueAfter = (answer.body.steps as { dueAt: string }[]).map(
    (step) => Date.parse(step.dueAt) - createdAt
  )

  expect(dueAfter).toEqual([0, 3 * day, 7 * day])
  expect(await enrollments()).toEqual([
    {
      app_name: 'shop',
      body_expired: 0,
      domain: 'acme.dev',
      has_ended: 0,
      key: 'onboarding-kim',
      series_name: 'onboarding',
      state: 'active',
      to_address: 'kim@example.com'
    }
  ])
  expect(await steps()).toEqual(
    ['Welcome', 'Three tips', 'How is it going?'].map((subject, index) => ({
      enrollment_id: id,
      failure_reason: null,
      outcome_uncertain: 0,
      position: index + 1,
      state: 'scheduled',
      subject
    }))
  )
  expect([
    await stored(`series/acme.dev/${id}/1.html`),
    await stored(`series/acme.dev/${id}/1.txt`),
    await stored(`series/acme.dev/${id}/3.html`),
    await stored(`series/acme.dev/${id}/3.txt`)
  ]).toEqual(['<p>Welcome</p>', 'Welcome', '', 'Check-in'])
})

test('the same key with the same content gives the same enrolment; other content is refused', async () => {
  const { enroll, enrollments, steps } = await setupSeries()
  const first = await enroll(onboarding)
  const again = await enroll(onboarding)
  const other = await enroll({ ...onboarding, series: 'welcome' })

  expect(again).toEqual(first)
  expect(other).toEqual({
    body: {
      message: 'key "onboarding-kim" was already used for a different enrolment. Use a new key.'
    },
    status: 422
  })
  expect((await enrollments()).length).toEqual(1)
  expect((await steps()).length).toEqual(3)
})

test('two enrolments with one key at the same time make one, and the loser leaves no steps', async () => {
  const { enroll, enrollments, steps } = await setupSeries()
  const answers = await Promise.all([enroll(onboarding), enroll(onboarding), enroll(onboarding)])

  expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200])
  expect(new Set(answers.map((answer) => answer.body.id)).size).toEqual(1)
  expect((await enrollments()).length).toEqual(1)
  expect((await steps()).length).toEqual(3)
})

test('a suppressed address is accepted as unsubscribed, with every step skipped and no bodies stored', async () => {
  const { enroll, enrollments, sql, stored } = await setupSeries()

  await sql(
    (client) => client`
      INSERT INTO suppressions (app_name, address, reason, created_at)
      VALUES ('shop', 'kim@example.com', 'unsubscribed', '2026-11-01T00:00:00.000Z')
    `
  )

  const answer = await enroll(onboarding)
  const id = String(answer.body.id)

  expect(answer).toEqual({
    body: {
      ...enrolled,
      state: 'unsubscribed',
      steps: enrolled.steps.map((step) => ({ ...step, state: 'skipped' }))
    },
    status: 200
  })
  expect((await enrollments()).map((row) => [row.state, row.has_ended])).toEqual([
    ['unsubscribed', 1]
  ])
  expect([
    await stored(`series/acme.dev/${id}/1.html`),
    await stored(`series/acme.dev/${id}/1.txt`)
  ]).toEqual([null, null])
})

test('the address is suppressed per app: another app still enrols it', async () => {
  const { enroll, sql } = await setupSeries()

  await sql(
    (client) => client`
      INSERT INTO suppressions (app_name, address, reason, created_at)
      VALUES ('other', 'kim@example.com', 'unsubscribed', '2026-11-01T00:00:00.000Z')
    `
  )

  expect((await enroll(onboarding)).body.state).toEqual('active')
})

test('refuses series without a provider, an app without series, and a missing key', async () => {
  const withoutProvider = await setupSeries({ withProvider: false })
  const withoutKey = await setupSeries({ isKeySet: false })
  const ready = await setupSeries()

  expect([
    await withoutProvider.enroll(onboarding),
    await ready.enroll(onboarding, blog),
    await withoutKey.enroll(onboarding)
  ]).toEqual([
    {
      body: {
        message:
          "Series need a mail provider that allows them. Add series: { provider: 'resend' } to mail.config.ts, deploy, and run bunx couriercrow set-secret RESEND_API_KEY."
      },
      status: 422
    },
    {
      body: {
        message:
          'blog is not set up for series. Add series: { from, postalAddress } to the app in mail.config.ts and deploy.'
      },
      status: 422
    },
    {
      body: {
        message:
          'Series are not set up yet: RESEND_API_KEY is missing. Run bunx couriercrow set-secret RESEND_API_KEY.'
      },
      status: 422
    }
  ])
  expect(await withoutKey.enrollments()).toEqual([])
})

test('credentials no app uses are refused with the not-in-use message', async () => {
  const { enroll, json } = await setupSeries()
  const refused = {
    body: {
      message:
        'These credentials are not in use. The app was removed from mail.config.ts, or its secret was rotated. Use the latest credentials from bunx couriercrow deploy or bunx couriercrow rotate-app-secret.'
    },
    status: 403
  }

  expect([
    await enroll(onboarding, { _tag: 'UnknownClient' }),
    await enroll(onboarding, { _tag: 'SendingApp', name: 'gone' }),
    await json({ _tag: 'SendingApp', name: 'gone' }, 'GET', '/api/series/enrollments/x')
  ]).toEqual([refused, refused, refused])
})

test('only apps enrol', async () => {
  const { enroll, json } = await setupSeries()
  const message = 'Only apps declared in mail.config.ts can send through this endpoint.'

  expect([
    await enroll(onboarding, chris),
    await json({ _tag: 'DeployClient' }, 'GET', '/api/series/enrollments/onboarding-kim'),
    await json(chris, 'DELETE', '/api/series/enrollments/onboarding-kim')
  ]).toEqual([
    { body: { message }, status: 403 },
    { body: { message }, status: 403 },
    { body: { message }, status: 403 }
  ])
})

const step = (after: string) => ({ after, html: '<p>Hi</p>', subject: 'Hi', text: 'Hi' })

test.each([
  ['no key', { ...onboarding, key: '  ' }, 422, 'Give every enrolment a key, for example onboarding-<user id>. It makes retries safe and lets you cancel it.'],
  ['a long key', { ...onboarding, key: 'k'.repeat(201) }, 422, 'The key is too long. Keep it to 200 characters or fewer.'],
  ['no series name', { ...onboarding, series: '' }, 422, "Name the series, for example series: 'onboarding'."],
  ['a long series name', { ...onboarding, series: 's'.repeat(101) }, 422, 'The series name is too long. Keep it to 100 characters or fewer.'],
  ['a bad address', { ...onboarding, to: 'kim' }, 422, '"kim" is not a valid email address. Check it and try again.'],
  ['too many steps', { ...onboarding, steps: Array.from({ length: 12 }, () => step('1 day')) }, 422, 'A series can have at most 10 steps. This one has 12.'],
  ['a step too far out', { ...onboarding, steps: [step('1 day'), step('120 days')] }, 422, 'The last step is 120 days after enrolment. The limit is 90 days.'],
  ['steps out of order', { ...onboarding, steps: [step('1 day'), step('5 days'), step('2 days')] }, 422, 'Steps must be in order of time. Step 3 (2 days) comes before step 2 (5 days).'],
  ['a bad duration', { ...onboarding, steps: [step('3 weeks')] }, 422, '"3 weeks" is not a duration. Use minutes, hours or days, for example "3 days".'],
  ['a step without a subject', { ...onboarding, steps: [step('1 day'), { ...step('2 days'), subject: ' ' }] }, 422, 'Step 2 needs a subject.'],
  ['a subject of control characters only', { ...onboarding, steps: [{ ...step('1 day'), subject: '\r\n\u0000\u007f' }] }, 422, 'Step 1 needs a subject.'],
  ['an empty step',{ ...onboarding, steps: [{ ...step('1 day'), html: '', text: '' }] }, 422, 'Step 1 is empty. Give it HTML, text or both.'],
  ['a long subject', { ...onboarding, steps: [{ ...step('1 day'), subject: 's'.repeat(1001) }] }, 422, 'The subject of step 1 is too long. Keep it to 1000 characters or fewer.'],
  ['a large step', { ...onboarding, steps: [step('1 day'), { ...step('2 days'), html: 'x'.repeat(500_001) }] }, 413, 'Step 2 is too large (501 KB of HTML). Keep each of HTML and text under 500 KB.']
])('refuses %s', async (_situation, body, status, message) => {
  const { enroll, enrollments } = await setupSeries()

  expect(await enroll(body)).toEqual({ body: { message }, status })
  expect(await enrollments()).toEqual([])
})

test('an app reads its own enrolment by key, and nobody else’s', async () => {
  const { enroll, json } = await setupSeries()
  const keyed = { ...onboarding, key: 'onboarding/kim 1' }
  const made = await enroll(keyed)
  const path = `/api/series/enrollments/${encodeURIComponent('onboarding/kim 1')}`
  const gone = { message: 'This app has no enrolment with that key. Check the key.' }

  expect([
    await json(shop, 'GET', path),
    await json(blog, 'GET', path),
    await json(shop, 'GET', '/api/series/enrollments/unknown')
  ]).toEqual([
    made,
    { body: gone, status: 404 },
    { body: gone, status: 404 }
  ])
})

test('cancelling skips the scheduled steps, and doing it again changes nothing', async () => {
  const { enroll, enrollments, json, sql, steps } = await setupSeries()
  const made = await enroll(onboarding)

  await sql(
    (client) => client`
      UPDATE enrollment_steps SET state = 'sent', sent_at = '2026-11-24T10:00:00.000Z'
      WHERE enrollment_id = ${String(made.body.id)} AND position = 1
    `
  )

  const cancelled = await json(shop, 'DELETE', '/api/series/enrollments/onboarding-kim')
  const again = await json(shop, 'DELETE', '/api/series/enrollments/onboarding-kim')

  expect(cancelled).toEqual({
    body: {
      ...enrolled,
      state: 'cancelled',
      steps: [
        { ...stepAnswer(1, 'Welcome', 'sent'), sentAt: '2026-11-24T10:00:00.000Z' },
        stepAnswer(2, 'Three tips', 'skipped'),
        stepAnswer(3, 'How is it going?', 'skipped')
      ]
    },
    status: 200
  })
  expect(again).toEqual(cancelled)
  expect((await enrollments()).map((row) => [row.state, row.has_ended])).toEqual([
    ['cancelled', 1]
  ])
  expect((await steps()).map((row) => row.state)).toEqual(['sent', 'skipped', 'skipped'])
  expect([
    await json(shop, 'DELETE', '/api/series/enrollments/unknown'),
    await json(blog, 'DELETE', '/api/series/enrollments/onboarding-kim')
  ]).toEqual([
    { body: { message: 'This app has no enrolment with that key. Check the key.' }, status: 404 },
    { body: { message: 'This app has no enrolment with that key. Check the key.' }, status: 404 }
  ])
})

test('a cancel that stopped after the enrolment row still skips the steps when repeated', async () => {
  const { enroll, json, sql, steps } = await setupSeries()

  await enroll(onboarding)
  await sql(
    (client) => client`UPDATE enrollments SET state = 'cancelled' WHERE key = 'onboarding-kim'`
  )
  await json(shop, 'DELETE', '/api/series/enrollments/onboarding-kim')

  expect((await steps()).map((row) => row.state)).toEqual(['skipped', 'skipped', 'skipped'])
})

test('a step queued for more than 5 minutes reads as failed and uncertain', async () => {
  const { enroll, json, sql } = await setupSeries()
  const made = await enroll(onboarding)

  await sql(
    (client) => client`
      UPDATE enrollment_steps SET state = 'queued', queued_at = '2020-01-01T00:00:00.000Z'
      WHERE enrollment_id = ${String(made.body.id)} AND position = 1
    `
  )

  const answer = await json(shop, 'GET', '/api/series/enrollments/onboarding-kim')

  expect((answer.body.steps as unknown[])[0]).toEqual({
    ...stepAnswer(1, 'Welcome', 'failed'),
    failureReason: 'the send did not finish',
    isOutcomeUncertain: true,
    notice: 'We could not confirm that this mail to kim@example.com was sent. It is not sent again.'
  })
})
