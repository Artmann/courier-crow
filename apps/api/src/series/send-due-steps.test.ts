import { expect, test } from 'bun:test'
import { queriesPerInvocation } from '@couriercrow/core'
import { Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { TestClock } from 'effect/testing'

import { DatabaseTimeout } from '../database/database-timeout'
import { SeriesQueries } from '../database/series-queries'
import { countStatements } from '../database/test-database'
import { rateLimitReason } from '../sending/mail-sender'
import { RawMailStore, StorageError } from '../storage/raw-mail-store'
import { chris, onboarding, setupSeries, shop } from '../testing/series-world'
import { quotaReason } from './resend-sender'
import { sendDueSteps } from './send-due-steps'
import { SeriesSenderMissing } from './series-sender'

const minute = 60_000
const day = 24 * 60 * minute

type World = Awaited<ReturnType<typeof setupSeries>>

// Runs the scheduler at a time after the enrolment. failingKeys: store keys
// whose reads fail. withoutKey: the deployment has no RESEND_API_KEY.
function runAt(
  world: World,
  time: number,
  options: {
    afterClaim?: Effect.Effect<void>
    failingKeys?: (key: string) => boolean
    // Runs on every read of a stored body.
    onRead?: Effect.Effect<void>
    withoutKey?: boolean
    // Replaces some of the queries, for example with ones that fail.
    wrapQueries?: (
      real: Parameters<typeof SeriesQueries.of>[0]
    ) => Partial<Parameters<typeof SeriesQueries.of>[0]>
  } = {}
) {
  return world.run(
    Effect.gen(function* () {
      yield* TestClock.setTime(time)

      return yield* sendDueSteps({ hostname: 'mail.acme.dev', pauseBetweenSends: 0 })
    }).pipe(
      Effect.provide(TestClock.layer()),
      options.withoutKey === true ? Effect.provide(SeriesSenderMissing) : (effect) => effect,
      Effect.provide(
        Layer.effect(
          RawMailStore,
          Effect.gen(function* () {
            const store = yield* RawMailStore
            const failing = options.failingKeys ?? (() => false)
            const onRead = options.onRead ?? Effect.void

            return RawMailStore.of({
              ...store,
              get: (key) =>
                failing(key)
                  ? Effect.fail(new StorageError({ message: 'The bucket is down.' }))
                  : onRead.pipe(Effect.andThen(store.get(key)))
            })
          })
        )
      ),
      Effect.provide(
        Layer.effect(
          SeriesQueries,
          Effect.gen(function* () {
            const real = yield* SeriesQueries
            const queries = SeriesQueries.of({ ...real, ...options.wrapQueries?.(real) })
            const afterClaim = options.afterClaim

            return afterClaim === undefined
              ? queries
              : SeriesQueries.of({
                  ...queries,
                  claimStep: (id, queuedAt) =>
                    queries.claimStep(id, queuedAt).pipe(Effect.tap(() => afterClaim))
                })
          })
        )
      )
    )
  )
}

async function enrolled(world: World, body: Record<string, unknown> = onboarding) {
  const answer = await world.enroll(body)
  const createdAt = Date.parse(String(answer.body.createdAt))

  return { createdAt, id: String(answer.body.id) }
}

async function tokenOf(world: World) {
  const rows = await world.sql(
    (client) => client<{ token: string }>`SELECT token FROM unsubscribe_tokens`
  )

  return rows.map((row) => row.token)
}

test('sends a step when it is due and not before, with the footer and the unsubscribe headers', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world)

  expect(await runAt(world, createdAt - minute)).toEqual({ failed: 0, postponed: 0, sent: 0, skipped: 0 })
  expect(await runAt(world, createdAt + minute)).toEqual({ failed: 0, postponed: 0, sent: 1, skipped: 0 })
  expect(await runAt(world, createdAt + 2 * day)).toEqual({ failed: 0, postponed: 0, sent: 0, skipped: 0 })

  const [token] = await tokenOf(world)
  const url = `https://mail.acme.dev/u/${token}`

  // 32 random bytes, lower-case base32, so a server that changes the case of
  // the mailto address cannot break it; the mailto local part is 64
  // characters, the most RFC 5321 allows.
  expect(token).toMatch(/^[a-z2-7]{52}$/)
  expect(`unsubscribe+${token}`.length).toEqual(64)
  expect<unknown>(await world.sent()).toEqual([
    {
      attachments: [],
      cc: [],
      from: { address: 'hello@acme.dev', name: '' },
      headers: {
        'List-Unsubscribe': `<${url}>, <mailto:unsubscribe+${token}@acme.dev>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
      },
      html: `<p>Welcome</p><div style="margin-top:32px;font-size:12px;color:#666"><p>Acme, 1 Main St, Dublin</p><p><a href="${url}">Unsubscribe</a></p></div>`,
      inReplyTo: null,
      references: [],
      subject: 'Welcome',
      text: `Welcome\n\n--\nAcme, 1 Main St, Dublin\nUnsubscribe: ${url}`,
      to: ['kim@example.com']
    }
  ])
  expect((await world.steps()).map((step) => step.state)).toEqual([
    'sent',
    'scheduled',
    'scheduled'
  ])
})

test('puts the footer before </body>, escapes the postal address, and sends a text-only step without HTML', async () => {
  const world = await setupSeries()

  await world.sql(
    (client) => client`
      UPDATE apps SET series_postal_address = 'Acme & Co, <1 Main St>' WHERE name = 'shop'
    `
  )

  const { createdAt } = await enrolled(world, {
    ...onboarding,
    steps: [
      { after: '0 minutes', html: '<html><body><p>Hi</p></BODY></html>', subject: 'Hi', text: 'Hi' },
      { after: '0 minutes', html: '', subject: 'Plain', text: 'Plain' }
    ]
  })

  // One step of an enrolment per run.
  await runAt(world, createdAt + minute)
  await runAt(world, createdAt + minute)

  const [token] = await tokenOf(world)
  const url = `https://mail.acme.dev/u/${token}`
  const mails = await world.sent()

  expect(mails.map((mail) => [mail.html, mail.text])).toEqual([
    [
      `<html><body><p>Hi</p><div style="margin-top:32px;font-size:12px;color:#666"><p>Acme &amp; Co, &lt;1 Main St&gt;</p><p><a href="${url}">Unsubscribe</a></p></div></BODY></html>`,
      `Hi\n\n--\nAcme & Co, <1 Main St>\nUnsubscribe: ${url}`
    ],
    [undefined, `Plain\n\n--\nAcme & Co, <1 Main St>\nUnsubscribe: ${url}`]
  ])
})

test('HTML the app left open keeps the text footer and the unsubscribe headers', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world, {
    ...onboarding,
    steps: [
      { after: '0 minutes', html: '<p>Hi</p><!-- never closed', subject: 'Comment', text: 'Hi' }
    ]
  })

  await runAt(world, createdAt + minute)

  const [mail] = await world.sent()
  const [token] = await tokenOf(world)

  expect<unknown>({
    headers: mail?.headers,
    html: mail?.html?.startsWith('<p>Hi</p><!-- never closed-->'),
    text: mail?.text
  }).toEqual({
    headers: {
      'List-Unsubscribe': `<https://mail.acme.dev/u/${token}>, <mailto:unsubscribe+${token}@acme.dev>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
    },
    html: true,
    text: `Hi\n\n--\nAcme, 1 Main St, Dublin\nUnsubscribe: https://mail.acme.dev/u/${token}`
  })
})

test('the last step finishes the enrolment', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world)

  await runAt(world, createdAt + minute)
  await runAt(world, createdAt + 3 * day + minute)

  expect((await world.enrollments()).map((row) => row.state)).toEqual(['active'])

  await runAt(world, createdAt + 7 * day + minute)

  expect((await world.enrollments()).map((row) => [row.state, row.has_ended])).toEqual([
    ['finished', 1]
  ])
  expect((await world.steps()).map((step) => step.state)).toEqual(['sent', 'sent', 'sent'])
  expect((await world.sent()).map((mail) => mail.subject)).toEqual([
    'Welcome',
    'Three tips',
    'How is it going?'
  ])
})

test('two overlapping runs send each step once', async () => {
  const world = await setupSeries()
  let createdAt = 0

  for (const [key, to] of [
    ['one', 'one@example.com'],
    ['two', 'two@example.com'],
    ['three', 'three@example.com']
  ] as const) {
    const made = await enrolled(world, {
      key,
      series: 'welcome',
      steps: [{ after: '0 minutes', html: '<p>Hi</p>', subject: key, text: 'Hi' }],
      to
    })

    createdAt = Math.max(createdAt, made.createdAt)
  }

  let overlaps = 0

  // While the first run sends its first mail, a second run starts.
  await world.duringSend(
    Effect.suspend(() => {
      overlaps += 1

      return overlaps === 1
        ? Effect.promise(() => runAt(world, createdAt + 10 * minute)).pipe(Effect.asVoid)
        : Effect.void
    })
  )
  await runAt(world, createdAt + 10 * minute)
  await world.duringSend(null)

  expect((await world.sent()).map((mail) => mail.subject).sort()).toEqual(['one', 'three', 'two'])
  expect((await world.steps()).map((step) => step.state)).toEqual(['sent', 'sent', 'sent'])
  expect((await world.enrollments()).map((row) => row.state)).toEqual([
    'finished',
    'finished',
    'finished'
  ])
})

test('steps of one enrolment go out in order, one per run', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world, {
    ...onboarding,
    steps: [
      { after: '0 minutes', html: '<p>1</p>', subject: 'One', text: '1' },
      { after: '1 minute', html: '<p>2</p>', subject: 'Two', text: '2' },
      { after: '2 minutes', html: '<p>3</p>', subject: 'Three', text: '3' }
    ]
  })
  const subjects = async () => (await world.sent()).map((mail) => mail.subject)

  await runAt(world, createdAt + 10 * minute)
  expect(await subjects()).toEqual(['One'])

  await runAt(world, createdAt + 10 * minute)
  await runAt(world, createdAt + 10 * minute)
  expect(await subjects()).toEqual(['One', 'Two', 'Three'])
})

test('a step put back by a retry holds the later steps of its enrolment', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world, {
    ...onboarding,
    steps: [
      { after: '0 minutes', html: '<p>1</p>', subject: 'One', text: '1' },
      { after: '5 minutes', html: '<p>2</p>', subject: 'Two', text: '2' }
    ]
  })

  await world.failWith(rateLimitReason)
  await runAt(world, createdAt + minute)
  await world.failWith(null)

  // Step two is due, but step one waits until 16 minutes.
  await runAt(world, createdAt + 10 * minute)
  expect(await world.sent()).toEqual([])

  await runAt(world, createdAt + 16 * minute)
  await runAt(world, createdAt + 16 * minute)
  expect((await world.sent()).map((mail) => mail.subject)).toEqual(['One', 'Two'])
})

test('a step more than 7 days late is skipped; a later step still goes out on its own time', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world)

  // Eight days late for the welcome, five for the tips, one for the check-in.
  expect(await runAt(world, createdAt + 8 * day)).toEqual({
    failed: 0,
    postponed: 0,
    sent: 0,
    skipped: 1
  })
  await runAt(world, createdAt + 8 * day)
  await runAt(world, createdAt + 8 * day)

  expect(
    (await world.steps()).map((step) => [step.position, step.state, step.failure_reason])
  ).toEqual([
    [1, 'skipped', 'too late to send'],
    [2, 'sent', null],
    [3, 'sent', null]
  ])
})

test('a cancel between the claim and the send stops the step', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world)

  const result = await runAt(world, createdAt + minute, {
    afterClaim: Effect.promise(() =>
      world.json(shop, 'DELETE', '/api/series/enrollments/onboarding-kim')
    ).pipe(Effect.asVoid)
  })

  expect(result).toEqual({ failed: 0, postponed: 0, sent: 0, skipped: 1 })
  expect(await world.sent()).toEqual([])
  expect((await world.steps()).map((step) => step.state)).toEqual([
    'skipped',
    'skipped',
    'skipped'
  ])
  expect((await world.enrollments()).map((row) => row.state)).toEqual(['cancelled'])
})

test('a step that would go back to scheduled is skipped when its enrolment ended meanwhile', async () => {
  for (const kind of ['blocked', 'rate limit'] as const) {
    const world = await setupSeries()
    const { createdAt } = await enrolled(world)

    // The app cancels while the provider is answering.
    await world.duringSend(
      Effect.promise(() =>
        world.json(shop, 'DELETE', '/api/series/enrollments/onboarding-kim')
      ).pipe(Effect.asVoid)
    )
    await (kind === 'blocked'
      ? world.failWith('API key is invalid', 'blocked')
      : world.failWith(rateLimitReason))
    await runAt(world, createdAt + minute)

    expect({ kind, steps: (await world.steps()).map((step) => step.state) }).toEqual({
      kind,
      steps: ['skipped', 'skipped', 'skipped']
    })
  }
})

test('an unsubscribe between the claim and the send stops the step and the enrolment', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world)

  const result = await runAt(world, createdAt + minute, {
    afterClaim: Effect.promise(() =>
      world.sql(
        (client) => client`
          INSERT INTO suppressions (app_name, address, reason, created_at)
          VALUES ('shop', 'kim@example.com', 'unsubscribed', '2026-11-24T00:00:00.000Z')
        `
      )
    ).pipe(Effect.asVoid)
  })

  expect(result).toEqual({ failed: 0, postponed: 0, sent: 0, skipped: 1 })
  expect(await world.sent()).toEqual([])
  expect((await world.steps()).map((step) => step.state)).toEqual([
    'skipped',
    'skipped',
    'skipped'
  ])
  expect((await world.enrollments()).map((row) => [row.state, row.has_ended])).toEqual([
    ['unsubscribed', 1]
  ])
})

test('a definite failure marks the step failed and the series goes on', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world)

  await world.failWith('The acme.dev domain is not verified.')
  expect(await runAt(world, createdAt + minute)).toEqual({ failed: 1, postponed: 0, sent: 0, skipped: 0 })
  await world.failWith(null)
  await runAt(world, createdAt + minute)
  await runAt(world, createdAt + 3 * day + minute)

  expect(await world.steps()).toEqual([
    expect.objectContaining({
      failure_reason: 'The acme.dev domain is not verified.',
      outcome_uncertain: 0,
      position: 1,
      state: 'failed'
    }),
    expect.objectContaining({ failure_reason: null, position: 2, state: 'sent' }),
    expect.objectContaining({ position: 3, state: 'scheduled' })
  ])
  expect((await world.sent()).map((mail) => mail.subject)).toEqual(['Three tips'])
})

test('a rate-limited step goes back to scheduled 15 minutes later and is sent then', async () => {
  const world = await setupSeries()
  const { createdAt, id } = await enrolled(world)

  await world.failWith(rateLimitReason)
  expect(await runAt(world, createdAt + minute)).toEqual({
    failed: 0,
    postponed: 1,
    sent: 0,
    skipped: 0
  })

  const [first] = await world.sql(
    (client) => client<{ attempts: number; due_at: string; state: string }>`
      SELECT state, due_at, attempts FROM enrollment_steps
      WHERE enrollment_id = ${id} AND position = 1
    `
  )

  expect<unknown>(first).toEqual({
    attempts: 1,
    due_at: new Date(createdAt + minute + 15 * minute).toISOString(),
    state: 'scheduled'
  })

  await world.failWith(null)
  expect(await runAt(world, createdAt + 10 * minute)).toEqual({
    failed: 0,
    postponed: 0,
    sent: 0,
    skipped: 0
  })
  expect(await runAt(world, createdAt + 16 * minute)).toEqual({
    failed: 0,
    postponed: 0,
    sent: 1,
    skipped: 0
  })
})

test('a step rate-limited five times fails on the sixth try with the rate-limit notice', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world)
  const results = []

  await world.failWith(rateLimitReason)

  for (let attempt = 0; attempt < 6; attempt++) {
    results.push(await runAt(world, createdAt + minute + attempt * 15 * minute))
  }

  expect(results.map((result) => [result.postponed, result.failed])).toEqual([
    [1, 0],
    [1, 0],
    [1, 0],
    [1, 0],
    [1, 0],
    [0, 1]
  ])
  expect((await world.steps())[0]).toEqual(
    expect.objectContaining({
      failure_reason: 'sending rate limit reached',
      outcome_uncertain: 0,
      state: 'failed'
    })
  )

  const answer = await world.json(shop, 'GET', '/api/series/enrollments/onboarding-kim')

  expect((answer.body.steps as { notice: string }[])[0]?.notice).toEqual(
    "Resend was limiting how fast this account can send, also after 5 more tries 15 minutes apart. This mail was not sent; the series goes on with its next step."
  )
})

test('a used-up quota puts the step back as it was, pauses series and stops the run', async () => {
  const world = await setupSeries()
  const [kim] = await two(world)
  const before = await firstSteps(world)

  // How the Resend sender reports daily_quota_exceeded and
  // monthly_quota_exceeded (resend-sender.ts).
  await world.failWith(quotaReason, 'blocked')

  expect(await runAt(world, kim.createdAt + minute)).toEqual({
    failed: 0,
    postponed: 0,
    sent: 0,
    skipped: 0
  })
  expect(await firstSteps(world)).toEqual(before)
  expect(await pause(world)).toEqual({
    reason: "Resend's sending quota is used up",
    since: expect.any(String)
  })

  // Runs that keep finding the quota used up spend nothing of the backlog.
  for (let run = 1; run <= 6; run++) {
    await runAt(world, kim.createdAt + minute + run * 15 * minute)
  }

  expect((await firstSteps(world)).map((step) => [step.state, step.attempts])).toEqual([
    ['scheduled', 0],
    ['scheduled', 0]
  ])
})

test('a rate-limited step is tried again later, and the run stops after it', async () => {
  const world = await setupSeries()
  const [kim] = await two(world)

  await world.failWith(rateLimitReason)

  expect(await runAt(world, kim.createdAt + minute)).toEqual({
    failed: 0,
    postponed: 1,
    sent: 0,
    skipped: 0
  })
  expect((await firstSteps(world)).map((step) => [step.key, step.state, step.attempts])).toEqual([
    ['a-kim', 'scheduled', 1],
    ['b-lee', 'scheduled', 0]
  ])
  expect(await pause(world)).toEqual(null)
})

test('an uncertain outcome is failed and uncertain and is not sent again', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world)

  await world.failWith('Resend did not answer within 30 seconds', 'uncertain')
  await runAt(world, createdAt + minute)
  await world.failWith(null)
  await runAt(world, createdAt + 2 * minute)
  await runAt(world, createdAt + day)

  expect((await world.steps())[0]).toEqual(
    expect.objectContaining({
      failure_reason: 'Resend did not answer within 30 seconds',
      outcome_uncertain: 1,
      state: 'failed'
    })
  )
  expect((await world.sent()).map((mail) => mail.subject)).toEqual(['Welcome'])
})

test('a step queued for more than 5 minutes is failed and uncertain and never sent again', async () => {
  const world = await setupSeries()
  const { createdAt, id } = await enrolled(world)
  const queuedAt = new Date(createdAt + minute).toISOString()

  await world.sql(
    (client) => client`
      UPDATE enrollment_steps SET state = 'queued', queued_at = ${queuedAt}
      WHERE enrollment_id = ${id} AND position = 1
    `
  )

  await runAt(world, createdAt + 4 * minute)

  expect((await world.steps())[0]).toEqual(expect.objectContaining({ state: 'queued' }))

  expect(await runAt(world, createdAt + 7 * minute)).toEqual({ failed: 1, postponed: 0, sent: 0, skipped: 0 })
  expect((await world.steps())[0]).toEqual(
    expect.objectContaining({
      failure_reason: 'the send did not finish',
      outcome_uncertain: 1,
      state: 'failed'
    })
  )
  expect(await world.sent()).toEqual([])
})

test('a step queued exactly 5 minutes ago is not stuck yet, for the run and for a reader alike', async () => {
  const world = await setupSeries()
  const { createdAt, id } = await enrolled(world)
  const queuedAt = createdAt + minute

  await world.sql(
    (client) => client`
      UPDATE enrollment_steps SET state = 'queued', queued_at = ${new Date(queuedAt).toISOString()}
      WHERE enrollment_id = ${id} AND position = 1
    `
  )

  await runAt(world, queuedAt + 5 * minute)

  expect((await world.steps())[0]).toEqual(expect.objectContaining({ state: 'queued' }))

  await runAt(world, queuedAt + 5 * minute + 1)

  expect((await world.steps())[0]).toEqual(
    expect.objectContaining({ failure_reason: 'the send did not finish', state: 'failed' })
  )
})

test('a step of an app that lost its series settings fails without being sent', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world)

  await world.sql(
    (client) => client`
      UPDATE apps SET series_from = NULL, series_postal_address = NULL WHERE name = 'shop'
    `
  )
  await runAt(world, createdAt + minute)

  expect((await world.steps())[0]).toEqual(
    expect.objectContaining({
      failure_reason: 'shop is no longer set up for series',
      outcome_uncertain: 0,
      state: 'failed'
    })
  )
  expect(await world.sent()).toEqual([])
})

test('a series sender stored under an older address pattern is read as it was stored', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world)

  await world.sql(
    (client) => client`UPDATE apps SET series_from = 'hello..old@acme.dev' WHERE name = 'shop'`
  )

  expect(await runAt(world, createdAt + minute)).toEqual({
    failed: 0,
    postponed: 0,
    sent: 1,
    skipped: 0
  })
  expect<unknown>((await world.sent()).map((mail) => mail.from.address)).toEqual([
    'hello..old@acme.dev'
  ])
})

test('one run sends at most 40 steps; the next run sends the rest', async () => {
  const world = await setupSeries()
  let createdAt = 0

  for (let index = 0; index < 41; index++) {
    const made = await enrolled(world, {
      key: `welcome-${index}`,
      series: 'welcome',
      steps: [{ after: '0 minutes', html: '', subject: 'Welcome', text: 'Welcome' }],
      to: `person${index}@example.com`
    })

    createdAt = Math.max(createdAt, made.createdAt)
  }

  expect(await runAt(world, createdAt + minute)).toEqual({ failed: 0, postponed: 0, sent: 40, skipped: 0 })
  expect(await runAt(world, createdAt + minute)).toEqual({ failed: 0, postponed: 0, sent: 1, skipped: 0 })
  expect((await tokenOf(world)).length).toEqual(41)
})

async function firstSteps(world: World) {
  return world.sql(
    (client) => client<{ attempts: number; due_at: string; key: string; state: string }>`
      SELECT enrollments.key AS key, enrollment_steps.state AS state,
        enrollment_steps.due_at AS due_at, enrollment_steps.attempts AS attempts
      FROM enrollment_steps JOIN enrollments ON enrollments.id = enrollment_steps.enrollment_id
      WHERE enrollment_steps.position = 1 ORDER BY enrollments.key
    `
  )
}

// Two enrolments, one after the other, so a-kim's first step is due first.
async function two(world: World) {
  const kim = await enrolled(world, { ...onboarding, key: 'a-kim' })

  await new Promise((resolve) => setTimeout(resolve, 5))

  return [kim, await enrolled(world, { ...onboarding, key: 'b-lee', to: 'lee@example.com' })] as const
}

async function pause(world: World) {
  const answer = await world.json(chris, 'GET', '/api/apps/shop/enrollments')

  return answer.body.pause
}

test('without a provider key a run claims nothing and says series are paused', async () => {
  const world = await setupSeries()
  const [kim] = await two(world)

  expect(await runAt(world, kim.createdAt + minute, { withoutKey: true })).toEqual({
    failed: 0,
    postponed: 0,
    sent: 0,
    skipped: 0
  })
  expect((await firstSteps(world)).map((step) => [step.state, step.attempts])).toEqual([
    ['scheduled', 0],
    ['scheduled', 0]
  ])
  expect(await pause(world)).toEqual({ reason: 'RESEND_API_KEY is missing', since: expect.any(String) })
})

test('without a provider key and without any step to send, series are not paused', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world, {
    ...onboarding,
    steps: [{ after: '0 minutes', html: '', subject: 'Welcome', text: 'Welcome' }]
  })

  await runAt(world, createdAt + minute)
  expect(await pause(world)).toEqual(null)

  // The only step went out; nothing is left to send.
  await runAt(world, createdAt + 2 * minute, { withoutKey: true })
  expect(await pause(world)).toEqual(null)
})

test('the missing-key pause ends on the first run with a key, even with nothing due', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world, {
    ...onboarding,
    steps: [{ after: '3 days', html: '', subject: 'Later', text: 'Later' }]
  })

  await runAt(world, createdAt + minute, { withoutKey: true })
  expect(await pause(world)).toEqual({ reason: 'RESEND_API_KEY is missing', since: expect.any(String) })

  expect(await runAt(world, createdAt + 2 * minute)).toEqual({
    failed: 0,
    postponed: 0,
    sent: 0,
    skipped: 0
  })
  expect(await pause(world)).toEqual(null)
})

test('a pause keeps its first time while its reason stays, and starts again when the reason changes', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world)
  const iso = (time: number) => new Date(time).toISOString()

  await world.failWith('API key is invalid', 'blocked')
  await runAt(world, createdAt + minute)
  await runAt(world, createdAt + 20 * minute)
  const sameReason = await pause(world)

  await world.failWith(quotaReason, 'blocked')
  await runAt(world, createdAt + 40 * minute)
  const otherReason = await pause(world)

  expect({ otherReason, sameReason }).toEqual({
    otherReason: { reason: quotaReason, since: iso(createdAt + 40 * minute) },
    sameReason: { reason: 'API key is invalid', since: iso(createdAt + minute) }
  })
})

test('a pause ends at the start of a run when no step of an active enrolment is left to send', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world)

  await world.failWith('API key is invalid', 'blocked')
  await runAt(world, createdAt + minute)
  expect(await pause(world)).toEqual({ reason: 'API key is invalid', since: expect.any(String) })

  // The only enrolment is cancelled while series are paused.
  await world.json(shop, 'DELETE', '/api/series/enrollments/onboarding-kim')

  expect(await runAt(world, createdAt + 2 * minute)).toEqual({
    failed: 0,
    postponed: 0,
    sent: 0,
    skipped: 0
  })
  expect(await pause(world)).toEqual(null)
})

test('steps due during a long pause go out after it instead of being skipped as too late', async () => {
  for (const kind of ['blocked', 'missing key'] as const) {
    const world = await setupSeries()
    const { createdAt } = await enrolled(world)

    // Paused from the first minute for 11 days: the welcome was due at
    // once, the tips on day 3, the check-in on day 7.
    for (const time of [createdAt + minute, createdAt + 5 * day, createdAt + 11 * day - minute]) {
      if (kind === 'blocked') {
        await world.failWith('API key is invalid', 'blocked')
        await runAt(world, time)
      } else {
        await runAt(world, time, { withoutKey: true })
      }
    }

    await world.failWith(null)

    for (let run = 0; run < 3; run++) {
      await runAt(world, createdAt + 11 * day)
    }

    expect({
      kind,
      sent: (await world.sent()).map((mail) => mail.subject),
      steps: (await world.steps()).map((step) => step.state)
    }).toEqual({
      kind,
      sent: ['Welcome', 'Three tips', 'How is it going?'],
      steps: ['sent', 'sent', 'sent']
    })
    expect(await pause(world)).toEqual(null)
  }
})

test('a step that was more than 7 days late before a pause began is still skipped after it', async () => {
  const world = await setupSeries()
  const { createdAt } = await enrolled(world)

  // The key goes missing on day 8, when the welcome is 8 days late, the tips
  // 5 and the check-in 1; it is back on day 9.
  await runAt(world, createdAt + 8 * day, { withoutKey: true })

  for (let run = 0; run < 3; run++) {
    await runAt(world, createdAt + 9 * day)
  }

  expect({
    sent: (await world.sent()).map((mail) => mail.subject),
    steps: (await world.steps()).map((step) => [step.state, step.failure_reason])
  }).toEqual({
    sent: ['Three tips', 'How is it going?'],
    steps: [
      ['skipped', 'too late to send'],
      ['sent', null],
      ['sent', null]
    ]
  })
})

test('a refused key puts the step back as it was, stops the run, and pauses series until a send works', async () => {
  const world = await setupSeries()
  const [kim] = await two(world)
  const before = await firstSteps(world)

  await world.failWith('API key is invalid', 'blocked')
  expect(await runAt(world, kim.createdAt + minute)).toEqual({
    failed: 0,
    postponed: 0,
    sent: 0,
    skipped: 0
  })
  // Both untouched: the first went back with its due time, the second was
  // not claimed.
  expect(await firstSteps(world)).toEqual(before)
  expect(await pause(world)).toEqual({ reason: 'API key is invalid', since: expect.any(String) })

  await world.failWith(null)
  expect((await runAt(world, kim.createdAt + 2 * minute)).sent).toEqual(2)
  expect(await pause(world)).toEqual(null)
})

test('after an uncertain outcome the run records it and stops', async () => {
  const world = await setupSeries()
  const [kim] = await two(world)

  await world.failWith('Resend answered with status 500', 'uncertain')

  expect(await runAt(world, kim.createdAt + minute)).toEqual({
    failed: 1,
    postponed: 0,
    sent: 0,
    skipped: 0
  })
  expect((await firstSteps(world)).map((step) => step.state)).toEqual(['failed', 'scheduled'])
})

test('a step whose bodies cannot be read goes back 15 minutes later and the others are sent; after 5 tries it fails', async () => {
  const world = await setupSeries()
  const [kim, lee] = await two(world)
  const failing = (key: string) => key.includes(kim.id)

  expect(await runAt(world, kim.createdAt + minute, { failingKeys: failing })).toEqual({
    failed: 0,
    postponed: 1,
    sent: 1,
    skipped: 0
  })
  expect(await firstSteps(world)).toEqual([
    {
      attempts: 1,
      due_at: new Date(kim.createdAt + 16 * minute).toISOString(),
      key: 'a-kim',
      state: 'scheduled'
    },
    expect.objectContaining({ key: 'b-lee', state: 'sent' })
  ])

  for (let attempt = 1; attempt < 6; attempt++) {
    await runAt(world, kim.createdAt + minute + attempt * 15 * minute, { failingKeys: failing })
  }

  expect((await world.steps()).find((step) => step.enrollment_id === kim.id)).toEqual(
    expect.objectContaining({ failure_reason: 'could not be prepared', outcome_uncertain: 0, state: 'failed' })
  )
  expect(lee.id).not.toEqual(kim.id)
})

test('an unsubscribe or a cancel while the bodies are read stops the step', async () => {
  for (const change of [
    // Each body read runs it, so it must be safe to repeat.
    "INSERT INTO suppressions (app_name, address, reason, created_at) VALUES ('shop', 'kim@example.com', 'unsubscribed', '2026-11-24T00:00:00.000Z') ON CONFLICT DO NOTHING",
    "UPDATE enrollments SET state = 'cancelled', ended_at = '2026-11-24T00:00:00.000Z'"
  ]) {
    const world = await setupSeries()
    const { createdAt } = await enrolled(world)

    const result = await runAt(world, createdAt + minute, {
      onRead: Effect.promise(() => world.sql((client) => client.unsafe(change))).pipe(Effect.asVoid)
    })

    expect({ change, result, sent: (await world.sent()).length }).toEqual({
      change,
      result: { failed: 0, postponed: 0, sent: 0, skipped: 1 },
      sent: 0
    })
  }
})

// Fails a query on its first call only, like a database that hiccups once.
function failingOnce<Arguments extends unknown[], Value, Failure>(
  run: (...args: Arguments) => Effect.Effect<Value, Failure>
): (...args: Arguments) => Effect.Effect<Value, Failure | DatabaseTimeout> {
  let calls = 0

  return (...args) =>
    Effect.suspend((): Effect.Effect<Value, Failure | DatabaseTimeout> => {
      calls += 1

      return calls === 1
        ? Effect.fail(new DatabaseTimeout({ operation: 'test' }))
        : run(...args)
    })
}

test('a failed claim does not stop the run: the other steps go out', async () => {
  const world = await setupSeries()
  const [kim] = await two(world)

  const result = await runAt(world, kim.createdAt + minute, {
    wrapQueries: (real) => ({ claimStep: failingOnce(real.claimStep) })
  })

  expect(result.sent).toEqual(1)
  expect((await firstSteps(world)).map((step) => [step.key, step.state])).toEqual([
    ['a-kim', 'scheduled'],
    ['b-lee', 'sent']
  ])
})

test('a failed record does not stop the run; a step the provider never saw goes back as it was', async () => {
  // The step was sent, so it stays queued for the stuck rule: it may have
  // gone out and is never sent again.
  const sent = await setupSeries()
  const [kim] = await two(sent)

  await runAt(sent, kim.createdAt + minute, {
    wrapQueries: (real) => ({ markStepSent: failingOnce(real.markStepSent) })
  })

  expect((await firstSteps(sent)).map((step) => [step.key, step.state])).toEqual([
    ['a-kim', 'queued'],
    ['b-lee', 'sent']
  ])

  // Eight days late: the skip of the first step is not recorded, so it goes
  // back to scheduled unchanged and the next run skips it.
  const late = await setupSeries()
  const [first] = await two(late)
  const before = await firstSteps(late)

  await runAt(late, first.createdAt + 8 * day, {
    wrapQueries: (real) => ({ skipStep: failingOnce(real.skipStep) })
  })

  expect(await firstSteps(late)).toEqual([
    before[0],
    expect.objectContaining({ key: 'b-lee', state: 'skipped' })
  ])
})

test('a run stops claiming steps 4 minutes after it started', async () => {
  const world = await setupSeries()
  const [kim] = await two(world)

  // The first send takes four minutes.
  await world.duringSend(TestClock.adjust('4 minutes'))

  expect(await runAt(world, kim.createdAt + minute)).toEqual({
    failed: 0,
    postponed: 0,
    sent: 1,
    skipped: 0
  })
  expect((await firstSteps(world)).map((step) => step.state)).toEqual(['sent', 'scheduled'])
})

test('a run with more due and stuck steps than it takes stays within the queries of one invocation', async () => {
  const world = await setupSeries()
  const now = Date.parse('2027-01-01T03:00:00.000Z')
  const at = (milliseconds: number) => new Date(now - milliseconds).toISOString()

  // 150 enrolments whose next step is due, every address unsubscribed
  // meanwhile: the costliest way through a step. And 150 more whose step
  // was claimed and never finished.
  await world.run(
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const store = yield* RawMailStore
      const numbers = sql.literal(
        'WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 300)'
      )

      yield* sql`
        ${numbers}
        INSERT INTO enrollments (
          id, app_name, key, series_name, to_address, domain, content_hash, state, created_at
        )
        SELECT 'enrollment-' || n, 'shop', 'key-' || n, 'welcome', 'person-' || n || '@example.com',
          'acme.dev', 'hash', 'active', ${at(60 * minute)}
        FROM numbers
      `
      yield* sql`
        ${numbers}
        INSERT INTO enrollment_steps (
          id, enrollment_id, position, due_at, subject, state, queued_at, created_at
        )
        SELECT 'step-' || n, 'enrollment-' || n, 1, ${at(30 * minute)}, 'Welcome',
          CASE WHEN n <= 150 THEN 'scheduled' ELSE 'queued' END,
          CASE WHEN n <= 150 THEN NULL ELSE ${at(10 * minute)} END,
          ${at(60 * minute)}
        FROM numbers
      `
      yield* sql`
        ${numbers}
        INSERT INTO suppressions (app_name, address, reason, created_at)
        SELECT 'shop', 'person-' || n || '@example.com', 'unsubscribed', ${at(minute)}
        FROM numbers WHERE n <= 150
      `

      for (let number = 1; number <= 150; number++) {
        yield* store.put(`series/acme.dev/enrollment-${number}/1.html`, new TextEncoder().encode('<p>Hi</p>'))
        yield* store.put(`series/acme.dev/enrollment-${number}/1.txt`, new TextEncoder().encode('Hi'))
      }
    })
  )

  const { result, statements } = await world.run(
    countStatements(
      Effect.gen(function* () {
        yield* TestClock.setTime(now)

        return yield* sendDueSteps({ hostname: 'mail.acme.dev', pauseBetweenSends: 0 })
      })
    ).pipe(Effect.provide(TestClock.layer()))
  )

  // 534: the start of the run, 50 stuck steps given up, 40 steps at 12.
  expect(statements).toBeLessThanOrEqual(queriesPerInvocation)
  expect(result).toEqual({ failed: 50, postponed: 0, sent: 0, skipped: 40 })
})

test('one token per app and address, used by every series mail to it', async () => {
  const world = await setupSeries()
  const first = await enrolled(world)

  await enrolled(world, { ...onboarding, key: 'other', series: 'other' })
  await runAt(world, first.createdAt + minute + 1000)

  const [token] = await tokenOf(world)

  expect((await tokenOf(world)).length).toEqual(1)
  expect((await world.sent()).map((mail) => mail.headers?.['List-Unsubscribe'])).toEqual([
    `<https://mail.acme.dev/u/${token}>, <mailto:unsubscribe+${token}@acme.dev>`,
    `<https://mail.acme.dev/u/${token}>, <mailto:unsubscribe+${token}@acme.dev>`
  ])
})
