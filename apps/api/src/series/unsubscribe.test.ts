import { expect, test } from 'bun:test'
import { Effect, Layer, ManagedRuntime, Scope } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'

import { DeliveryProblemQueries } from '../database/delivery-problem-queries'
import { DirectoryRepository } from '../database/directory-repository'
import { ReadingQueries } from '../database/reading-queries'
import { SendingQueries } from '../database/sending-queries'
import { SeriesQueries } from '../database/series-queries'
import { seedExampleDirectory, TestDatabase } from '../database/test-database'
import { ThreadRepository } from '../database/thread-repository'
import { TransactionalQueries } from '../database/transactional-queries'
import { NotSignedIn } from '../http-errors'
import { Identity } from '../identity/identity'
import { handleEmail } from '../receiving/handle-email'
import type { IncomingEmail } from '../receiving/handle-email'
import { MailSenderRecording } from '../sending/mail-sender'
import { RawMailStoreMemory } from '../storage/raw-mail-store'
import { OutreachServices } from '../testing/outreach-services'
import { createWorker } from '../worker'
import type { Environment } from '../worker'
import { SeriesSenderMissing } from './series-sender'

// Lower-case base32: 32 bytes are 52 characters.
const token = 'a'.repeat(50) + '27'

// One database for the mail runtime: shop with one active enrolment of
// kim@example.com that has a step sent and a step scheduled.
const seed = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient

    yield* seedExampleDirectory
    yield* sql`
      INSERT INTO apps (name, domain, client_id, series_from, series_postal_address)
      VALUES ('shop', 'acme.dev', 'shop-client', 'hello@acme.dev', 'Acme, Dublin')
    `
    yield* sql`
      INSERT INTO unsubscribe_tokens (token, app_name, address, created_at)
      VALUES (${token}, 'shop', 'kim@example.com', '2026-11-01T00:00:00.000Z')
    `
    yield* sql`
      INSERT INTO enrollments (
        id, app_name, key, series_name, to_address, domain, content_hash, state, created_at
      ) VALUES (
        'enrollment-1', 'shop', 'onboarding-kim', 'onboarding', 'kim@example.com',
        'acme.dev', 'hash', 'active', '2026-11-01T00:00:00.000Z'
      )
    `
    yield* sql`
      INSERT INTO enrollment_steps (id, enrollment_id, position, due_at, subject, state, created_at)
      VALUES
        ('step-1', 'enrollment-1', 1, '2026-11-01T00:00:00.000Z', 'Welcome', 'sent', '2026-11-01T00:00:00.000Z'),
        ('step-2', 'enrollment-1', 2, '2099-11-04T00:00:00.000Z', 'Tips', 'scheduled', '2026-11-01T00:00:00.000Z')
    `
  })
)

async function setup() {
  const services = seed.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        DeliveryProblemQueries.layer,
        DirectoryRepository.layer,
        RawMailStoreMemory,
        SeriesQueries.layer,
        ThreadRepository.layer
      )
    ),
    Layer.provideMerge(TestDatabase)
  )
  const scope = await Effect.runPromise(Scope.make())
  const context = await Effect.runPromise(Layer.buildWithScope(services, scope))
  // The worker and the test share one database.
  const mailLayer = Layer.succeedContext(context)
  const runtime = ManagedRuntime.make(mailLayer)
  const notSignedIn = Layer.succeed(
    Identity,
    Identity.of({
      caller: () => Effect.fail(new NotSignedIn({ message: 'Sign in to continue.' }))
    })
  )
  const webLayer = Layer.mergeAll(
    DeliveryProblemQueries.layer,
    DirectoryRepository.layer,
    MailSenderRecording,
    OutreachServices,
    RawMailStoreMemory,
    ReadingQueries.layer,
    SendingQueries.layer,
    SeriesQueries.layer,
    SeriesSenderMissing,
    ThreadRepository.layer,
    TransactionalQueries.layer
  ).pipe(Layer.provideMerge(TestDatabase), Layer.provideMerge(notSignedIn))
  const worker = createWorker({
    mail: () => mailLayer,
    maintenance: () => Layer.empty as never,
    series: () => Layer.empty as never,
    web: () => webLayer
  })
  const environment = {
    ACCESS_AUDIENCE: 'audience',
    ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
    APP_HOSTNAME: 'mail.acme.dev',
    ASSETS: { fetch: () => Promise.resolve(new Response('from assets')) },
    DATABASE: undefined as never,
    DEPLOY_CLIENT_ID: 'client',
    MAIL_STORE: undefined as never,
    SEND_EMAIL: undefined as never
  } satisfies Environment

  const fetch = async (path: string, init: RequestInit = {}) => {
    const response = await worker.fetch(
      new Request(`https://mail.acme.dev${path}`, init),
      environment
    )

    return {
      body: await response.text(),
      headers: Object.fromEntries(response.headers.entries()),
      status: response.status
    }
  }

  // The rows the unsubscribe touches.
  const state = () =>
    runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient
        const suppressions = yield* sql`SELECT app_name, address, reason FROM suppressions`
        const enrollments = yield* sql`
          SELECT state, ended_at IS NOT NULL AS has_ended FROM enrollments
        `
        const steps = yield* sql`SELECT position, state FROM enrollment_steps ORDER BY position`
        const messages = yield* sql`SELECT id FROM messages`

        return { enrollments, messages: messages.length, steps, suppressions }
      })
    )

  return { environment, fetch, runtime, state, worker }
}

const pageHeaders = {
  'cache-control': 'no-store',
  'content-security-policy':
    "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'content-type': 'text/html; charset=utf-8',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'x-robots-tag': 'noindex'
}

const unsubscribed = {
  enrollments: [{ has_ended: 1, state: 'unsubscribed' }],
  messages: 0,
  steps: [
    { position: 1, state: 'sent' },
    { position: 2, state: 'skipped' }
  ],
  suppressions: [{ address: 'kim@example.com', app_name: 'shop', reason: 'unsubscribed' }]
}

const untouched = {
  enrollments: [{ has_ended: 0, state: 'active' }],
  messages: 0,
  steps: [
    { position: 1, state: 'sent' },
    { position: 2, state: 'scheduled' }
  ],
  suppressions: []
}

test('GET shows the question and one button, changes nothing, and needs no sign-in', async () => {
  const { fetch, state } = await setup()
  const page = await fetch(`/u/${token}`)

  expect(page.status).toEqual(200)
  expect(page.headers).toEqual(pageHeaders)
  expect(page.body).toContain('<h1>Unsubscribe kim@example.com from shop mail?</h1>')
  expect(page.body).toContain('<form method="post"><button type="submit">Unsubscribe</button></form>')
  expect(page.body.toLowerCase()).not.toContain('<script')
  expect(await state()).toEqual(untouched)
})

test('POST unsubscribes the address from the app and shows the success page, also when repeated', async () => {
  const { fetch, state } = await setup()
  const first = await fetch(`/u/${token}`, { method: 'POST' })
  const second = await fetch(`/u/${token}`, { method: 'POST' })

  expect(first.status).toEqual(200)
  expect(first.headers).toEqual(pageHeaders)
  expect(first.body).toContain(
    '<h1>You are unsubscribed.</h1><p>You will still get mail about your account.</p>'
  )
  expect(second).toEqual(first)
  expect(await state()).toEqual(unsubscribed)
})

test('a one-click POST from another site works', async () => {
  const { fetch, state } = await setup()
  const answer = await fetch(`/u/${token}`, {
    body: 'List-Unsubscribe=One-Click',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'sec-fetch-site': 'cross-site'
    },
    method: 'POST'
  })

  expect(answer.status).toEqual(200)
  expect(await state()).toEqual(unsubscribed)
})

test('the cross-site refusal still holds everywhere else', async () => {
  const { fetch } = await setup()
  const answer = await fetch('/api/admin/changes', {
    body: '{}',
    headers: { 'sec-fetch-site': 'cross-site' },
    method: 'POST'
  })

  expect(answer.status).toEqual(403)
})

test('an unknown token answers like a known one and changes nothing', async () => {
  const { fetch, state } = await setup()
  const unknown = 'b'.repeat(52)
  const success = await fetch(`/u/${token}`, { method: 'POST' })
  const fresh = await setup()

  expect([
    await fresh.fetch(`/u/${unknown}`),
    await fresh.fetch(`/u/${unknown}`, { method: 'POST' })
  ]).toEqual([success, success])
  expect(await fresh.state()).toEqual(untouched)
  expect((await state()).suppressions.length).toEqual(1)
})

test('nothing else under /u/ is answered, and no path reaches the API without sign-in', async () => {
  const { fetch, state } = await setup()
  const answers: Record<string, number> = {}

  for (const path of [
    '/u/',
    `/u/${token}/x`,
    `/u/${token}%2Fx`,
    '/u/a.b',
    `/u/${'a'.repeat(200)}`,
    '/u/../api/me',
    '/u/%2e%2e/api/me',
    '/u/%2E%2E/api/me',
    `/u/${token}/../../api/me`,
    '/u/..%2Fapi%2Fme',
    '/u/%2e%2e%2fapi%2fme'
  ]) {
    answers[path] = (await fetch(path)).status
  }

  expect(answers).toEqual({
    '/u/': 404,
    [`/u/${token}/x`]: 404,
    [`/u/${token}%2Fx`]: 404,
    '/u/a.b': 404,
    [`/u/${'a'.repeat(200)}`]: 404,
    // These are /api/me once the URL is read, and need a sign-in.
    '/u/../api/me': 401,
    '/u/%2e%2e/api/me': 401,
    '/u/%2E%2E/api/me': 401,
    [`/u/${token}/../../api/me`]: 401,
    '/u/..%2Fapi%2Fme': 404,
    '/u/%2e%2e%2fapi%2fme': 404
  })
  expect(await state()).toEqual(untouched)
})

test('other methods are refused', async () => {
  const { fetch, state } = await setup()

  expect(
    await Promise.all(
      ['PUT', 'DELETE', 'PATCH'].map(async (method) => {
        const answer = await fetch(`/u/${token}`, { method })

        return [answer.status, answer.headers['allow']]
      })
    )
  ).toEqual([
    [405, 'GET, POST'],
    [405, 'GET, POST'],
    [405, 'GET, POST']
  ])
  expect(await state()).toEqual(untouched)
})

function incoming(to: string) {
  const rejections: string[] = []
  const raw = new TextEncoder().encode('From: kim@example.com\r\nSubject: unsubscribe\r\n\r\nhi')
  const message: IncomingEmail = {
    from: 'kim@example.com',
    raw: new Response(raw).body as ReadableStream<Uint8Array>,
    rawSize: raw.byteLength,
    setReject: (reason) => {
      rejections.push(reason)
    },
    to
  }

  return { message, rejections }
}

test('mail to unsubscribe+<token>@<domain> unsubscribes and is not stored', async () => {
  const { runtime } = await setup()
  const { message, rejections } = incoming(`unsubscribe+${token}@acme.dev`)

  await handleEmail(message, { runtime, trustedAuthenticationHost: null })

  const rows = await runtime.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      return {
        enrollments: yield* sql`SELECT state FROM enrollments`,
        messages: (yield* sql`SELECT id FROM messages`).length,
        suppressions: (yield* sql`SELECT address FROM suppressions`).length
      }
    })
  )

  expect({ rejections, rows }).toEqual({
    rejections: [],
    rows: { enrollments: [{ state: 'unsubscribed' }], messages: 0, suppressions: 1 }
  })
})

test('mail to the unsubscribe address works whatever the case of the address', async () => {
  for (const to of [`UNSUBSCRIBE+${token.toUpperCase()}@ACME.DEV`, `unsubscribe+${token}@acme.dev`]) {
    const { runtime } = await setup()
    const { message, rejections } = incoming(to)

    await handleEmail(message, { runtime, trustedAuthenticationHost: null })

    const suppressions = await runtime.runPromise(
      Effect.gen(function* () {
        return (yield* (yield* SqlClient)`SELECT address FROM suppressions`).length
      })
    )

    expect({ rejections, suppressions, to }).toEqual({ rejections: [], suppressions: 1, to })
  }
})

test('the page takes the token in any case', async () => {
  const { fetch, state } = await setup()

  await fetch(`/u/${token.toUpperCase()}`, { method: 'POST' })

  expect(await state()).toEqual(unsubscribed)
})

test('mail to an unknown unsubscribe token is accepted and dropped', async () => {
  const { runtime } = await setup()
  const { message, rejections } = incoming(`unsubscribe+${'c'.repeat(52)}@acme.dev`)

  await handleEmail(message, { runtime, trustedAuthenticationHost: null })

  const rows = await runtime.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      return {
        messages: (yield* sql`SELECT id FROM messages`).length,
        suppressions: (yield* sql`SELECT address FROM suppressions`).length
      }
    })
  )

  expect({ rejections, rows }).toEqual({ rejections: [], rows: { messages: 0, suppressions: 0 } })
})
