import { expect, spyOn, test } from 'bun:test'
import { maxEnrollmentRequestBytes } from '@couriercrow/core'
import { Effect, Layer, Option } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'

import { ContactQueries } from './database/contact-queries'
import { DeliveryProblemQueries } from './database/delivery-problem-queries'
import { DatabaseTimeout } from './database/database-timeout'
import { DirectoryRepository } from './database/directory-repository'
import { ReadingQueries } from './database/reading-queries'
import { SendingQueries } from './database/sending-queries'
import { SeriesQueries } from './database/series-queries'
import { seedExampleDirectory, TestDatabase } from './database/test-database'
import { ThreadRepository } from './database/thread-repository'
import { TransactionalQueries } from './database/transactional-queries'
import { NotSignedIn } from './http-errors'
import { Identity } from './identity/identity'
import { MailSenderRecording } from './sending/mail-sender'
import { SeriesSenderFrom, SeriesSenderMissing } from './series/series-sender'
import {
  RawMailStore,
  RawMailStoreMemory,
  StorageError
} from './storage/raw-mail-store'
import { IdentityFixed } from './testing/identity-fixed'
import { OutreachServices } from './testing/outreach-services'
import { createWorker } from './worker'
import type { Environment, WorkerLayers } from './worker'

const notSignedIn = Layer.succeed(
  Identity,
  Identity.of({
    caller: () =>
      Effect.fail(new NotSignedIn({ message: 'Sign in to continue.' }))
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

const mailLayer = Layer.mergeAll(
  DeliveryProblemQueries.layer,
  DirectoryRepository.layer,
  RawMailStoreMemory,
  SeriesQueries.layer,
  ThreadRepository.layer
).pipe(Layer.provideMerge(TestDatabase))

// The same services, but the layer cannot be built.
function isDown<Provided, Failure>(layer: Layer.Layer<Provided, Failure>) {
  return Layer.merge(
    layer,
    Layer.effectDiscard(Effect.fail(new Error('Database is down.')))
  )
}

const maintenanceLayer = Layer.mergeAll(
  ContactQueries.layer,
  DeliveryProblemQueries.layer,
  DirectoryRepository.layer,
  RawMailStoreMemory,
  SendingQueries.layer,
  SeriesQueries.layer,
  ThreadRepository.layer,
  TransactionalQueries.layer
).pipe(Layer.provideMerge(TestDatabase))

// The series services with one enrolment whose first step is due.
const seriesLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient
    const store = yield* RawMailStore

    yield* sql`
      INSERT INTO apps (name, domain, client_id, series_from, series_postal_address)
      VALUES ('shop', 'acme.dev', 'shop-client', 'hello@acme.dev', 'Acme, Dublin')
    `
    // Due a minute ago: a step more than 7 days late is not sent.
    yield* sql`
      INSERT INTO enrollment_steps (id, enrollment_id, position, due_at, subject, state, created_at)
      VALUES (
        'step-1', 'enrollment-1', 1, ${new Date(Date.now() - 60_000).toISOString()},
        'Welcome', 'scheduled', '2026-01-01T00:00:00.000Z'
      )
    `
    yield* sql`
      INSERT INTO enrollments (
        id, app_name, key, series_name, to_address, domain, content_hash, state, created_at
      ) VALUES (
        'enrollment-1', 'shop', 'onboarding-kim', 'onboarding', 'kim@example.com',
        'acme.dev', 'hash', 'active', '2026-01-01T00:00:00.000Z'
      )
    `
    yield* store.put('series/acme.dev/enrollment-1/1.html', new TextEncoder().encode(''))
    yield* store.put('series/acme.dev/enrollment-1/1.txt', new TextEncoder().encode('Hi'))
  })
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      RawMailStoreMemory,
      SeriesQueries.layer,
      SeriesSenderFrom.pipe(Layer.provideMerge(MailSenderRecording))
    )
  ),
  Layer.provideMerge(TestDatabase)
)

const testLayers: WorkerLayers = {
  mail: () => mailLayer,
  maintenance: () => maintenanceLayer,
  series: () => seriesLayer,
  web: () => webLayer
}

function environmentWith(overrides: Partial<Environment>): Environment {
  return {
    ACCESS_AUDIENCE: 'audience',
    ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
    APP_HOSTNAME: 'mail.acme.dev',
    ASSETS: { fetch: () => Promise.resolve(new Response('from assets')) },
    AUTHENTICATION_HOST: '',
    // Never reached: the tests use their own layers.
    DATABASE: undefined as never,
    DEPLOY_CLIENT_ID: 'client',
    MAIL_STORE: undefined as never,
    SEND_EMAIL: undefined as never,
    ...overrides
  }
}

const generic = {
  message: 'Something went wrong on our side. Try again in a moment.'
}

const signIn = { message: 'Sign in to continue.' }

test('paths outside /api are served from the assets, whatever the spelling', async () => {
  const worker = createWorker(testLayers)

  for (const path of ['/inbox', '/API/me', '//api/me', '/%61pi/me', '/apix']) {
    const response = await worker.fetch(
      new Request(`https://mail.acme.dev${path}`),
      environmentWith({})
    )

    expect({ body: await response.text(), path }).toEqual({
      body: 'from assets',
      path
    })
  }
})

test('/api goes to the API and answers with JSON, not the web app', async () => {
  const worker = createWorker(testLayers)
  const response = await worker.fetch(
    new Request('https://mail.acme.dev/api'),
    environmentWith({})
  )

  expect(response.headers.get('content-type')).toContain('application/json')
  expect(response.status).toBeGreaterThanOrEqual(400)
  expect(await response.text()).not.toEqual('from assets')
})

test('an API path checks the sign-in', async () => {
  const worker = createWorker(testLayers)
  const response = await worker.fetch(
    new Request('https://mail.acme.dev/api/me'),
    environmentWith({})
  )

  expect({ body: await response.json(), status: response.status }).toEqual({
    body: signIn,
    status: 401
  })
})

test('the version is the build id the deploy command filled in', async () => {
  const asDeployClient = {
    ...testLayers,
    web: () =>
      Layer.merge(webLayer, IdentityFixed({ _tag: 'DeployClient' }))
  }
  const answer = async (environment: Environment) => {
    const response = await createWorker(asDeployClient).fetch(
      new Request('https://mail.acme.dev/api/admin/version'),
      environment
    )

    return { body: await response.json(), status: response.status }
  }

  expect([
    await answer(environmentWith({ APP_VERSION: '0.0.0-0123456789ab' })),
    await answer(environmentWith({ APP_VERSION: '' })),
    await answer(environmentWith({}))
  ]).toEqual([
    { body: { version: '0.0.0-0123456789ab' }, status: 200 },
    { body: { version: 'dev' }, status: 200 },
    { body: { version: 'dev' }, status: 200 }
  ])
})

test('a request from another site or subdomain that changes something is refused; reads and the CLI pass', async () => {
  const worker = createWorker(testLayers)
  const answer = async (method: string, site: string | null) => {
    const response = await worker.fetch(
      new Request('https://mail.acme.dev/api/mailboxes/hello@acme.dev/attachments', {
        body: method === 'GET' ? null : 'x',
        headers: site === null ? {} : { 'sec-fetch-site': site },
        method
      }),
      environmentWith({})
    )

    return { body: await response.json(), status: response.status }
  }
  const refused = {
    body: { message: 'This request came from another site and was refused.' },
    status: 403
  }

  expect([
    await answer('POST', 'cross-site'),
    await answer('DELETE', 'cross-site'),
    await answer('POST', 'same-site'),
    await answer('DELETE', 'same-site'),
    await answer('POST', 'same-origin'),
    await answer('POST', null),
    await answer('GET', 'cross-site')
  ]).toEqual([
    refused,
    refused,
    refused,
    refused,
    // The sign-in check answers the others.
    { body: signIn, status: 401 },
    { body: signIn, status: 401 },
    { body: expect.anything(), status: expect.any(Number) }
  ])
})

test('a missing or empty variable fails every API request and is logged', async () => {
  const worker = createWorker(testLayers)
  const log = spyOn(console, 'error').mockImplementation(() => undefined)

  try {
    for (const name of [
      'ACCESS_AUDIENCE',
      'ACCESS_TEAM_DOMAIN',
      'DEPLOY_CLIENT_ID'
    ] as const) {
      for (const path of ['/api', '/api/me']) {
        log.mockClear()

        const response = await worker.fetch(
          new Request(`https://mail.acme.dev${path}`),
          environmentWith({ [name]: '' })
        )

        expect({
          body: await response.json(),
          logged: String(log.mock.calls[0]?.[0]).includes(name),
          status: response.status
        }).toEqual({ body: generic, logged: true, status: 500 })
      }
    }
  } finally {
    log.mockRestore()
  }
})

test('a web handler that failed to build is built again on the next request', async () => {
  let builds = 0
  const worker = createWorker({
    ...testLayers,
    web: () => {
      builds += 1

      return builds === 1 ? isDown(webLayer) : webLayer
    }
  })
  const log = spyOn(console, 'error').mockImplementation(() => undefined)

  try {
    const first = await worker.fetch(
      new Request('https://mail.acme.dev/api/me'),
      environmentWith({})
    )
    const second = await worker.fetch(
      new Request('https://mail.acme.dev/api/me'),
      environmentWith({})
    )

    expect([
      { body: await first.json(), status: first.status },
      { body: await second.json(), status: second.status }
    ]).toEqual([
      { body: generic, status: 500 },
      { body: signIn, status: 401 }
    ])
  } finally {
    log.mockRestore()
  }
})

function rawMessage(recipient: string) {
  const text = `From: support@stripe.com\r\nTo: ${recipient}\r\nSubject: Hi\r\nMessage-ID: <one@stripe.com>\r\n\r\nHello\r\n`
  const raw = new TextEncoder().encode(text)
  const rejections: string[] = []

  return {
    message: {
      from: 'support@stripe.com',
      raw: new Response(raw).body as ReadableStream<Uint8Array>,
      rawSize: raw.byteLength,
      setReject: (reason: string) => {
        rejections.push(reason)
      },
      to: recipient
    },
    rejections
  }
}

test('a mail runtime that failed to build is built again on the next message', async () => {
  let builds = 0
  const worker = createWorker({
    ...testLayers,
    mail: () => {
      builds += 1

      return builds === 1 ? isDown(mailLayer) : mailLayer
    }
  })
  const log = spyOn(console, 'error').mockImplementation(() => undefined)

  try {
    await expect(
      worker.email(rawMessage('nobody@acme.dev').message, environmentWith({}))
    ).rejects.toThrow()

    const second = rawMessage('nobody@acme.dev')

    await worker.email(second.message, environmentWith({}))

    expect({ builds, rejections: second.rejections }).toEqual({
      builds: 2,
      rejections: ['No such mailbox: nobody@acme.dev']
    })
  } finally {
    log.mockRestore()
  }
})

test('an ordinary storage failure while handling a message keeps the mail runtime', async () => {
  let builds = 0
  const failingStore = Layer.succeed(
    RawMailStore,
    RawMailStore.of({
      delete: () => Effect.void,
      deleteByPrefix: () => Effect.succeed({ isDone: true }),
      list: () => Effect.succeed({ isTruncated: false, objects: [] }),
      get: () => Effect.succeed(Option.none()),
      put: () =>
        Effect.fail(new StorageError({ message: 'The store is down.' }))
    })
  )
  const base = Layer.mergeAll(
    DeliveryProblemQueries.layer,
    DirectoryRepository.layer,
    failingStore,
    SeriesQueries.layer,
    ThreadRepository.layer
  ).pipe(Layer.provideMerge(TestDatabase))
  const seeded = Layer.merge(
    base,
    Layer.effectDiscard(seedExampleDirectory).pipe(Layer.provide(base))
  )
  const worker = createWorker({
    ...testLayers,
    mail: () => {
      builds += 1

      return seeded
    }
  })
  const log = spyOn(console, 'error').mockImplementation(() => undefined)

  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(
        worker.email(rawMessage('hello@acme.dev').message, environmentWith({}))
      ).rejects.toThrow()
    }

    expect(builds).toEqual(1)
  } finally {
    log.mockRestore()
  }
})

test('an absent AUTHENTICATION_HOST is treated as empty', async () => {
  const worker = createWorker(testLayers)
  const { message, rejections } = rawMessage('nobody@acme.dev')
  const environment = environmentWith({})

  delete environment.AUTHENTICATION_HOST
  await worker.email(message, environment)

  expect(rejections).toEqual(['No such mailbox: nobody@acme.dev'])
})

test('a layer that throws while it is built is logged and rethrown', async () => {
  const worker = createWorker({
    ...testLayers,
    mail: () => {
      throw new Error('Cannot build.')
    }
  })
  const log = spyOn(console, 'error').mockImplementation(() => undefined)

  try {
    await expect(
      worker.email(rawMessage('hello@acme.dev').message, environmentWith({}))
    ).rejects.toThrow('Cannot build.')

    expect(log).toHaveBeenCalledTimes(1)
  } finally {
    log.mockRestore()
  }
})

test('the scheduled run expires app bodies even when the sweep fails, and then fails', async () => {
  const failingSweep = Layer.effect(
    SendingQueries,
    Effect.gen(function* () {
      const real = yield* SendingQueries

      return SendingQueries.of({
        ...real,
        sweepUploads: () => Effect.die(new Error('The sweep broke.'))
      })
    })
  ).pipe(Layer.provide(SendingQueries.layer))
  const maintenance = Layer.mergeAll(
    ContactQueries.layer,
    DeliveryProblemQueries.layer,
    RawMailStoreMemory,
    failingSweep,
    SeriesQueries.layer,
    ThreadRepository.layer,
    TransactionalQueries.layer
  ).pipe(Layer.provideMerge(TestDatabase))
  const worker = createWorker({ ...testLayers, maintenance: () => maintenance })
  const log = spyOn(console, 'log').mockImplementation(() => undefined)
  const logError = spyOn(console, 'error').mockImplementation(() => undefined)

  try {
    const outcome = await worker
      .scheduled({ cron: '0 3 * * *', scheduledTime: 0 }, environmentWith({}))
      .then(
        () => 'finished',
        () => 'failed'
      )

    expect({
      errors: logError.mock.calls.map((call) => call[0]),
      logged: log.mock.calls,
      outcome
    }).toEqual({
      errors: ['The scheduled run (0 3 * * *) failed to sweep abandoned uploads'],
      logged: [
        ['Deleted the stored bodies of 0 messages sent by apps.'],
        ['Deleted the stored bodies of 0 series enrolments.'],
        ['Removed 0 left-over series steps and 0 stored files.'],
        ['Finished 0 series enrolments that had no step left.'],
        ['Removed 0 contact rows of mail that was never saved.'],
        ['Finished the saves of 0 messages that stopped halfway. 0 failed and are tried again tomorrow.'],
        ['Removed 0 delivery problems without a message.']
      ],
      outcome: 'failed'
    })
  } finally {
    log.mockRestore()
    logError.mockRestore()
  }
})

test('an enrolment body larger than the limit is refused before it is read', async () => {
  const worker = createWorker(testLayers)
  const message = {
    message: "This enrolment is too large. Keep each step's HTML and text under 500 KB."
  }
  const post = (body: string | ReadableStream<Uint8Array>) =>
    worker.fetch(
      new Request('https://mail.acme.dev/api/series/enrollments', {
        body,
        headers: { 'content-type': 'application/json' },
        method: 'POST'
      }),
      environmentWith({})
    )
  const tooLarge = 'x'.repeat(maxEnrollmentRequestBytes + 1)
  const streamed = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(tooLarge))
      controller.close()
    }
  })

  const small = JSON.stringify({ steps: [], to: 'ada@example.com' })
  const answers = [await post(tooLarge), await post(streamed), await post(small)]

  expect(
    await Promise.all(
      answers.map(async (answer) => ({ body: await answer.json(), status: answer.status }))
    )
  ).toEqual([
    { body: message, status: 413 },
    { body: message, status: 413 },
    // Small enough: the body reaches the API whole, which asks for a token.
    { body: signIn, status: 401 }
  ])
})

test('the run every 5 minutes sends the due series steps and logs what came of them', async () => {
  const worker = createWorker(testLayers)
  const log = spyOn(console, 'log').mockImplementation(() => undefined)

  try {
    await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: 0 }, environmentWith({}))

    expect(log.mock.calls).toEqual([['Series: 1 sent, 0 tried again later, 0 failed, 0 skipped.']])
  } finally {
    log.mockRestore()
  }
})

test('the run every 5 minutes fails without APP_HOSTNAME and sends nothing', async () => {
  const worker = createWorker(testLayers)
  const logError = spyOn(console, 'error').mockImplementation(() => undefined)

  try {
    const outcome = await worker
      .scheduled({ cron: '*/5 * * * *', scheduledTime: 0 }, environmentWith({ APP_HOSTNAME: ' ' }))
      .then(
        () => 'finished',
        () => 'failed'
      )

    expect({ errors: logError.mock.calls.map((call) => call[0]), outcome }).toEqual({
      errors: [
        'The variable APP_HOSTNAME is missing or empty in wrangler.jsonc. Series are not sent until it is set.'
      ],
      outcome: 'failed'
    })
  } finally {
    logError.mockRestore()
  }
})

test('the daily run does not need the series services, and the 5-minute run does not need the maintenance ones', async () => {
  const worker = createWorker({
    ...testLayers,
    maintenance: () => isDown(maintenanceLayer),
    series: () => isDown(seriesLayer)
  })
  const log = spyOn(console, 'log').mockImplementation(() => undefined)
  const logError = spyOn(console, 'error').mockImplementation(() => undefined)

  try {
    const outcomes = [
      await worker
        .scheduled({ cron: '0 3 * * *', scheduledTime: 0 }, environmentWith({}))
        .then(
          () => 'finished',
          () => 'failed'
        ),
      await worker
        .scheduled({ cron: '*/5 * * * *', scheduledTime: 0 }, environmentWith({}))
        .then(
          () => 'finished',
          () => 'failed'
        )
    ]

    expect({ errors: logError.mock.calls.map((call) => call[0]), outcomes }).toEqual({
      errors: [
        'The scheduled run (0 3 * * *) failed to sweep abandoned uploads',
        'The scheduled run (0 3 * * *) failed to expire the bodies of mail sent by apps',
        'The scheduled run (0 3 * * *) failed to expire the bodies of ended series enrolments',
        'The scheduled run (0 3 * * *) failed to remove what unsaved series enrolments left behind',
        'The scheduled run (0 3 * * *) failed to finish series enrolments with no step left',
        'The scheduled run (0 3 * * *) failed to remove the contact rows of mail that was never saved',
        'The scheduled run (0 3 * * *) failed to finish the saves of mail that stopped halfway',
        'The scheduled run (0 3 * * *) failed to remove delivery problems without a message',
        'The scheduled run (*/5 * * * *) failed to send the due series mail'
      ],
      outcomes: ['failed', 'failed']
    })
  } finally {
    log.mockRestore()
    logError.mockRestore()
  }
})

test('the scheduled run sweeps abandoned uploads and logs how many', async () => {
  let swept: unknown = null
  const store = Layer.succeed(
    RawMailStore,
    RawMailStore.of({
      delete: (keys) =>
        Effect.sync(() => {
          swept = keys
        }),
      deleteByPrefix: () => Effect.succeed({ isDone: true }),
      list: () => Effect.succeed({ isTruncated: false, objects: [] }),
      get: () => Effect.succeed(Option.none()),
      put: () => Effect.void
    })
  )
  // The services, with one upload from long ago already stored.
  const maintenance = Layer.effectDiscard(
    Effect.gen(function* () {
      yield* seedExampleDirectory
      yield* (yield* SendingQueries).saveUpload({
        contentType: 'text/plain',
        filename: 'a.txt',
        id: 'old',
        mailbox: 'hello@acme.dev' as never,
        sizeInBytes: 1,
        storageKey: 'attachments/hello@acme.dev/uploads/old',
        uploadedAt: '2020-01-01T00:00:00.000Z'
      })
    })
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ContactQueries.layer,
        DeliveryProblemQueries.layer,
        DirectoryRepository.layer,
        SendingQueries.layer,
        SeriesQueries.layer,
        ThreadRepository.layer,
        TransactionalQueries.layer,
        store
      )
    ),
    Layer.provideMerge(TestDatabase)
  )
  const worker = createWorker({
    ...testLayers,
    maintenance: () => maintenance
  })
  const log = spyOn(console, 'log').mockImplementation(() => undefined)

  try {
    await worker.scheduled({ cron: '0 3 * * *', scheduledTime: 0 }, environmentWith({}))

    expect({ logged: log.mock.calls, swept }).toEqual({
      logged: [
        ['Deleted 1 abandoned uploads.'],
        ['Deleted the stored bodies of 0 messages sent by apps.'],
        ['Deleted the stored bodies of 0 series enrolments.'],
        ['Removed 0 left-over series steps and 0 stored files.'],
        ['Finished 0 series enrolments that had no step left.'],
        ['Removed 0 contact rows of mail that was never saved.'],
        ['Finished the saves of 0 messages that stopped halfway. 0 failed and are tried again tomorrow.'],
        ['Removed 0 delivery problems without a message.']
      ],
      swept: ['attachments/hello@acme.dev/uploads/old']
    })
  } finally {
    log.mockRestore()
  }
})


const bouncedEvent = {
  metadata: { eventTimestamp: '2026-12-26T15:02:07.935Z' },
  payload: { messageId: '<one@acme.dev>', recipient: 'anna@example.com' },
  type: 'cf.email.sending.message.bounced'
}

// A batch as Cloudflare hands it over, and what was answered for each message.
function deliveryBatch(bodies: readonly unknown[]) {
  const answers: string[] = []

  return {
    answers,
    batch: {
      messages: bodies.map((body, index) => ({
        ack: () => {
          answers.push(`ack ${index}`)
        },
        body,
        retry: () => {
          answers.push(`retry ${index}`)
        }
      }))
    }
  }
}

test('delivery events are stored, and one that cannot be read is skipped', async () => {
  const stored: unknown[] = []
  const recording = Layer.effect(
    DeliveryProblemQueries,
    Effect.gen(function* () {
      const real = yield* DeliveryProblemQueries
      const sql = yield* SqlClient

      return DeliveryProblemQueries.of({
        ...real,
        record: (problem) =>
          Effect.gen(function* () {
            yield* real.record(problem)

            stored.push(
              ...(yield* sql`SELECT recipient, kind FROM delivery_problems`.pipe(Effect.orDie))
            )
          })
      })
    })
  ).pipe(Layer.provide(DeliveryProblemQueries.layer))
  const worker = createWorker({
    ...testLayers,
    mail: () =>
      Layer.mergeAll(
        DeliveryProblemQueries.layer,
        DirectoryRepository.layer,
        RawMailStoreMemory,
        recording,
        SeriesQueries.layer,
        ThreadRepository.layer
      ).pipe(Layer.provideMerge(TestDatabase))
  })
  const { answers, batch } = deliveryBatch([
    { payload: { recipient: 'anna@example.com' }, type: 'cf.email.sending.message.bounced' },
    { type: 'cf.email.sending.message.delivered' },
    bouncedEvent
  ])
  const logError = spyOn(console, 'error').mockImplementation(() => undefined)

  try {
    await worker.queue(batch, environmentWith({}))

    expect({ answers, errors: logError.mock.calls, stored }).toEqual({
      answers: ['ack 0', 'ack 1', 'ack 2'],
      errors: [
        [
          'A delivery event could not be read and was skipped.',
          { type: 'cf.email.sending.message.bounced' }
        ]
      ],
      stored: [{ kind: 'bounced', recipient: 'anna@example.com' }]
    })
  } finally {
    logError.mockRestore()
  }
})

test('a delivery event that cannot be stored is tried again, and the others are not', async () => {
  const failing = Layer.succeed(
    DeliveryProblemQueries,
    DeliveryProblemQueries.of({
      findByProviderIds: () => Effect.die('not used'),
      record: () => Effect.fail(new DatabaseTimeout({ operation: 'record' })),
      removeUnmatched: () => Effect.die('not used')
    })
  )
  const worker = createWorker({
    ...testLayers,
    mail: () => Layer.merge(mailLayer, failing)
  })
  const { answers, batch } = deliveryBatch([
    bouncedEvent,
    { type: 'cf.email.sending.message.delivered' }
  ])
  const logError = spyOn(console, 'error').mockImplementation(() => undefined)

  try {
    await worker.queue(batch, environmentWith({}))

    expect({ answers, errors: logError.mock.calls.map((call) => call[0]) }).toEqual({
      answers: ['retry 0', 'ack 1'],
      errors: ['A delivery event could not be stored. It will be tried again.']
    })
  } finally {
    logError.mockRestore()
  }
})

test('a batch fails when the services cannot be built, so Cloudflare sends it again', async () => {
  const worker = createWorker({ ...testLayers, mail: () => isDown(mailLayer) })
  const { answers, batch } = deliveryBatch([bouncedEvent])
  const logError = spyOn(console, 'error').mockImplementation(() => undefined)

  try {
    const outcome = await worker.queue(batch, environmentWith({})).then(
      () => 'finished',
      () => 'failed'
    )

    expect({ answers, outcome }).toEqual({ answers: [], outcome: 'failed' })
  } finally {
    logError.mockRestore()
  }
})
