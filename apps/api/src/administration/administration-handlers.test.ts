import { expect, test } from 'bun:test'
import { EmailAddress, queriesPerInvocation } from '@couriercrow/core'
import { Effect, Layer, Logger, Option, Schema, Scope } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'

import { DeliveryProblemQueries } from '../database/delivery-problem-queries'
import { DirectoryRepository } from '../database/directory-repository'
import { ReadingQueries } from '../database/reading-queries'
import { SendingQueries } from '../database/sending-queries'
import {
  resetStatementCount,
  seedExampleDirectory,
  statementCount,
  TestDatabase
} from '../database/test-database'
import { ThreadRepository } from '../database/thread-repository'
import { TransactionalQueries } from '../database/transactional-queries'
import { NotSignedIn } from '../http-errors'
import { Identity } from '../identity/identity'
import type { Caller } from '../identity/identity'
import { MailSenderRecording } from '../sending/mail-sender'
import { SeriesSender } from '../series/series-sender'
import { SeriesServicesWithoutKey } from '../testing/series-services'
import { RawMailStore, RawMailStoreMemory } from '../storage/raw-mail-store'
import { IdentityFixed } from '../testing/identity-fixed'
import { OutreachServices } from '../testing/outreach-services'
import { seedMail } from '../testing/seed-mail'
import { makeWebHandler } from '../web-handler'
import type { ApiServices } from '../web-handler'

const decodeEmail = Schema.decodeUnknownSync(EmailAddress)

const deploy: Caller = { _tag: 'DeployClient' }
const person: Caller = {
  _tag: 'Person',
  email: decodeEmail('chris@example.com')
}

const notSignedIn = Layer.succeed(
  Identity,
  Identity.of({
    caller: () =>
      Effect.fail(new NotSignedIn({ message: 'Sign in to continue.' }))
  })
)

function isCaller(value: Caller | Layer.Layer<Identity>): value is Caller {
  return !Layer.isLayer(value)
}

const baseLayer = Layer.mergeAll(
  DeliveryProblemQueries.layer,
  DirectoryRepository.layer,
  MailSenderRecording,
  RawMailStoreMemory,
  ReadingQueries.layer,
  OutreachServices,
  SendingQueries.layer,
  SeriesServicesWithoutKey,
  ThreadRepository.layer,
  TransactionalQueries.layer
).pipe(Layer.provideMerge(TestDatabase))

type Base = Layer.Success<typeof baseLayer>

const exampleChanges = [
  { _tag: 'AddDomain', domain: 'acme.dev' },
  { _tag: 'AddPerson', email: 'chris@example.com', name: 'Chris' },
  { _tag: 'AddPerson', email: 'sam@example.com', name: 'Sam' },
  { _tag: 'AddMailbox', address: 'billing@acme.dev', domain: 'acme.dev' },
  { _tag: 'AddMailbox', address: 'hello@acme.dev', domain: 'acme.dev' },
  {
    _tag: 'GrantAccess',
    mailbox: 'billing@acme.dev',
    person: 'chris@example.com'
  },
  {
    _tag: 'GrantAccess',
    mailbox: 'hello@acme.dev',
    person: 'chris@example.com'
  },
  {
    _tag: 'GrantAccess',
    mailbox: 'hello@acme.dev',
    person: 'sam@example.com'
  }
]

const exampleState = {
  apps: [],
  domains: ['acme.dev'],
  mailboxes: [
    {
      address: 'billing@acme.dev',
      domain: 'acme.dev',
      people: ['chris@example.com'],
      state: 'active'
    },
    {
      address: 'hello@acme.dev',
      domain: 'acme.dev',
      people: ['chris@example.com', 'sam@example.com'],
      state: 'active'
    }
  ],
  people: [
    { email: 'chris@example.com', name: 'Chris' },
    { email: 'sam@example.com', name: 'Sam' }
  ],
  hasEnrollments: false,
  // The tests run without RESEND_API_KEY.
  hasSeriesProviderKey: false,
  seriesProvider: null,
  unsubscribePageNeededUntil: null
}

const emptyState = {
  apps: [],
  domains: [],
  hasEnrollments: false,
  hasSeriesProviderKey: false,
  mailboxes: [],
  people: [],
  seriesProvider: null,
  unsubscribePageNeededUntil: null
}

async function setup(isSeeded = false) {
  const scope = await Effect.runPromise(Scope.make())
  const context = await Effect.runPromise(
    Layer.buildWithScope(baseLayer, scope)
  )

  async function run<Value, Failure>(
    program: Effect.Effect<Value, Failure, Base>
  ): Promise<Value> {
    return Effect.runPromise(
      program.pipe(Effect.provideContext(context)) as Effect.Effect<
        Value,
        Failure,
        never
      >
    )
  }

  if (isSeeded) {
    await run(seedExampleDirectory)
  }

  async function json(
    who: Caller | Layer.Layer<Identity>,
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ body: unknown; status: number }> {
    const identity = isCaller(who) ? IdentityFixed(who) : who
    const services = Layer.merge(
      Layer.succeedContext(context),
      identity
    ) as Layer.Layer<ApiServices>
    const response = await makeWebHandler(services).handler(
      new Request(`https://mail.acme.dev${path}`, {
        ...(body === undefined
          ? {}
          : {
              body: JSON.stringify(body),
              headers: { 'content-type': 'application/json' }
            }),
        method
      })
    )
    const text = await response.text()

    return {
      body: text === '' ? null : JSON.parse(text),
      status: response.status
    }
  }

  return { json, run }
}

test('a person is refused on every administration endpoint', async () => {
  const { json } = await setup(true)
  const forbidden = {
    body: { message: 'Only the deploy command can call this endpoint.' },
    status: 403
  }

  expect(await json(person, 'GET', '/api/admin/state')).toEqual(forbidden)
  expect(await json(person, 'POST', '/api/admin/changes', [])).toEqual(
    forbidden
  )
  expect(
    await json(person, 'DELETE', '/api/admin/mailboxes/hello@acme.dev')
  ).toEqual(forbidden)
  expect(await json(person, 'GET', '/api/admin/version')).toEqual(forbidden)
})

test('a sending app is refused on every administration endpoint', async () => {
  const { json } = await setup(true)
  const app: Caller = { _tag: 'SendingApp', name: 'shop' }
  const forbidden = {
    body: { message: 'Only the deploy command can call this endpoint.' },
    status: 403
  }

  expect(await json(app, 'GET', '/api/admin/state')).toEqual(forbidden)
  expect(await json(app, 'POST', '/api/admin/changes', [])).toEqual(forbidden)
  expect(
    await json(app, 'DELETE', '/api/admin/mailboxes/hello@acme.dev')
  ).toEqual(forbidden)
  expect(await json(app, 'GET', '/api/admin/version')).toEqual(forbidden)
})

test('a caller who is not signed in gets a 401 on every endpoint', async () => {
  const { json } = await setup(true)
  const refused = { body: { message: 'Sign in to continue.' }, status: 401 }

  expect(await json(notSignedIn, 'GET', '/api/admin/state')).toEqual(refused)
  expect(
    await json(notSignedIn, 'POST', '/api/admin/changes', {
      changes: exampleChanges
    })
  ).toEqual(refused)
  expect(
    await json(notSignedIn, 'DELETE', '/api/admin/mailboxes/hello@acme.dev')
  ).toEqual(refused)
  expect(await json(notSignedIn, 'GET', '/api/admin/version')).toEqual(refused)
})

test('the deploy command applies changes and reads the state back', async () => {
  const { json } = await setup()

  expect(
    await json(deploy, 'POST', '/api/admin/changes', {
      changes: exampleChanges
    })
  ).toEqual({ body: null, status: 204 })
  expect(await json(deploy, 'GET', '/api/admin/state')).toEqual({
    body: exampleState,
    status: 200
  })
})

test('posting the same change list twice leaves the same state', async () => {
  const { json } = await setup()
  const body = { changes: exampleChanges }

  await json(deploy, 'POST', '/api/admin/changes', body)
  await json(deploy, 'POST', '/api/admin/changes', body)

  expect(await json(deploy, 'GET', '/api/admin/state')).toEqual({
    body: exampleState,
    status: 200
  })
})

test('the state says whether RESEND_API_KEY is set, never its value', async () => {
  const scope = await Effect.runPromise(Scope.make())
  const context = await Effect.runPromise(Layer.buildWithScope(baseLayer, scope))
  const services = Layer.mergeAll(
    Layer.succeedContext(context),
    // Replaces the sender without a key.
    SeriesSender.fromKey('re_secret_value', () => Promise.reject(new Error('unused'))),
    IdentityFixed(deploy),
    Logger.layer([Logger.make(() => undefined)])
  ) as Layer.Layer<ApiServices>
  const response = await makeWebHandler(services).handler(
    new Request('https://mail.acme.dev/api/admin/state')
  )
  const text = await response.text()

  expect(JSON.parse(text)).toEqual({ ...emptyState, hasSeriesProviderKey: true })
  expect(text.includes('re_secret_value')).toEqual(false)
})

test('the state says until when mail already sent links to the unsubscribe page', async () => {
  const { json, run } = await setup(true)
  const day = 24 * 60 * 60_000
  const endedAt = new Date(Date.now() - 10 * day).toISOString()

  await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* sql`
        INSERT INTO enrollments (
          id, app_name, key, series_name, to_address, domain, content_hash, state, created_at, ended_at
        ) VALUES (
          'e1', 'shop', 'k1', 'onboarding', 'kim@example.com', 'acme.dev', 'hash',
          'finished', ${endedAt}, ${endedAt}
        )
      `
    })
  )

  const state = (await json(deploy, 'GET', '/api/admin/state')).body as Record<string, unknown>

  expect([state['hasEnrollments'], state['unsubscribePageNeededUntil']]).toEqual([
    true,
    new Date(Date.parse(endedAt) + 30 * day).toISOString()
  ])
})

test('addresses stored under an older, looser pattern come back as stored and can be removed', async () => {
  const { json, run } = await setup()
  // Two dots in a row: today's pattern refuses it.
  const old = 'old..name@acme.dev'

  await json(deploy, 'POST', '/api/admin/changes', { changes: exampleChanges })
  await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* sql`INSERT INTO people (email, name) VALUES (${old}, 'Old')`
      yield* sql`INSERT INTO mailboxes (address, domain, state) VALUES (${old}, 'acme.dev', 'active')`
      yield* sql`INSERT INTO mailbox_access (mailbox_address, person_email) VALUES (${old}, ${old})`
      yield* sql`
        INSERT INTO apps (name, domain, series_from, series_postal_address)
        VALUES ('shop', 'acme.dev', ${old}, 'Acme, Dublin')
      `
      yield* sql`INSERT INTO app_senders (app_name, address) VALUES ('shop', ${old})`
      yield* sql`INSERT INTO app_viewers (app_name, person_email) VALUES ('shop', ${old})`
    })
  )

  const state = await json(deploy, 'GET', '/api/admin/state')

  expect(state).toEqual({
    body: {
      ...exampleState,
      apps: [
        {
          clientId: null,
          domain: 'acme.dev',
          name: 'shop',
          senders: [old],
          series: { from: old, postalAddress: 'Acme, Dublin' },
          viewers: [old]
        }
      ],
      mailboxes: [
        ...exampleState.mailboxes,
        { address: old, domain: 'acme.dev', people: [old], state: 'active' }
      ],
      people: [
        { email: 'chris@example.com', name: 'Chris' },
        { email: old, name: 'Old' },
        { email: 'sam@example.com', name: 'Sam' }
      ]
    },
    status: 200
  })

  // The removals the CLI plans for them are taken.
  expect(
    await json(deploy, 'POST', '/api/admin/changes', {
      changes: [
        { _tag: 'RevokeAccess', mailbox: old, person: old },
        { _tag: 'ArchiveMailbox', address: old },
        { _tag: 'RemoveApp', name: 'shop' },
        { _tag: 'RemovePerson', email: old }
      ]
    })
  ).toEqual({ body: null, status: 204 })
  expect(await json(deploy, 'GET', '/api/admin/state')).toEqual({
    body: {
      ...exampleState,
      mailboxes: [
        ...exampleState.mailboxes,
        { address: old, domain: 'acme.dev', people: [], state: 'archived' }
      ]
    },
    status: 200
  })
})

test('changes are applied in order', async () => {
  const { json } = await setup(true)

  expect(
    await json(deploy, 'POST', '/api/admin/changes', {
      changes: [
        { _tag: 'ArchiveMailbox', address: 'billing@acme.dev' },
        { _tag: 'RemovePerson', email: 'chris@example.com' }
      ]
    })
  ).toEqual({ body: null, status: 204 })
  expect(await json(deploy, 'GET', '/api/admin/state')).toEqual({
    body: {
      apps: [],
      domains: ['acme.dev'],
      mailboxes: [
        {
          address: 'billing@acme.dev',
          domain: 'acme.dev',
          people: [],
          state: 'archived'
        },
        {
          address: 'hello@acme.dev',
          domain: 'acme.dev',
          people: ['sam@example.com'],
          state: 'active'
        }
      ],
      hasEnrollments: false,
      hasSeriesProviderKey: false,
      people: [{ email: 'sam@example.com', name: 'Sam' }],
      seriesProvider: null,
      unsubscribePageNeededUntil: null
    },
    status: 200
  })
})

test('a bare list of changes is not valid', async () => {
  const { json } = await setup()

  expect(
    await json(deploy, 'POST', '/api/admin/changes', exampleChanges)
  ).toEqual({
    body: {
      message:
        'The change list is not valid. Update the Courier Crow CLI and API to the same version.'
    },
    status: 422
  })
  expect(await json(deploy, 'GET', '/api/admin/state')).toEqual({
    body: emptyState,
    status: 200
  })
})

test('changes that are not valid are refused and none is applied', async () => {
  const { json } = await setup()
  const message =
    'The change list is not valid. Update the Courier Crow CLI and API to the same version.'

  for (const body of [
    { changes: [...exampleChanges, { _tag: 'Explode' }] },
    { changes: 'nope' },
    { other: true },
    'nope',
    null
  ]) {
    expect(await json(deploy, 'POST', '/api/admin/changes', body)).toEqual({
      body: { message },
      status: 422
    })
  }

  expect(await json(deploy, 'GET', '/api/admin/state')).toEqual({
    body: emptyState,
    status: 200
  })
})

test('more than 200 changes are refused and none is applied', async () => {
  const { json } = await setup()
  const changes = Array.from({ length: 201 }, () => exampleChanges[0])

  expect(
    await json(deploy, 'POST', '/api/admin/changes', { changes })
  ).toEqual({
    body: {
      message:
        'That change list has more than 200 changes. Update the Courier Crow CLI to the version of the app and run deploy again; it sends changes in lists of 200.'
    },
    status: 422
  })
  expect(await json(deploy, 'GET', '/api/admin/state')).toEqual({
    body: emptyState,
    status: 200
  })
})

test('a full list of the costliest changes stays within the queries of one invocation', async () => {
  const { json, run } = await setup(true)
  const senders = Array.from({ length: 300 }, (unused, index) => `sender-${index}@acme.dev`)
  const viewers = Array.from({ length: 300 }, (unused, index) => `viewer-${index}@example.com`)

  // Apps with long lists, so replacing them deletes as many rows as it adds.
  await json(deploy, 'POST', '/api/admin/changes', {
    changes: [
      { _tag: 'AddApp', domain: 'acme.dev', name: 'shop' },
      { _tag: 'SetAppSenders', name: 'shop', senders },
      { _tag: 'SetAppViewers', name: 'shop', viewers }
    ]
  })

  // Half replace the long lists, half remove a person (3 statements each),
  // and a restore makes the purge check run too.
  const changes = [
    { _tag: 'RestoreMailbox', address: 'hello@acme.dev' },
    ...Array.from({ length: 199 }, (unused, index) =>
      index % 2 === 0
        ? {
            _tag: 'SetAppSenders',
            name: 'shop',
            senders: senders.map((sender) => sender.replace('sender', `sender${index}`))
          }
        : { _tag: 'RemovePerson', email: `person-${index}@example.com` }
    )
  ]

  await run(resetStatementCount)

  const answer = await json(deploy, 'POST', '/api/admin/changes', { changes })
  const statements = await run(statementCount)

  // 499: the purge check, the restore, 100 list replacements at 2 and 99
  // removals at 3.
  expect(answer).toEqual({ body: null, status: 204 })
  expect(statements).toBeLessThanOrEqual(queriesPerInvocation)
})

test('the deploy command adds an app, gives it a client id, and removes it', async () => {
  const { json } = await setup(true)
  const shop = {
    clientId: 'client-shop',
    domain: 'acme.dev',
    name: 'shop',
    senders: ['no-reply@acme.dev'],
    series: { from: 'no-reply@acme.dev', postalAddress: 'Acme, Dublin' },
    viewers: ['chris@example.com']
  }

  expect(
    await json(deploy, 'POST', '/api/admin/changes', {
      changes: [
        { _tag: 'AddApp', domain: 'acme.dev', name: 'shop' },
        { _tag: 'SetSeriesProvider', provider: 'resend' },
        {
          _tag: 'SetAppSeries',
          name: 'shop',
          series: { from: 'no-reply@acme.dev', postalAddress: 'Acme, Dublin' }
        },
        { _tag: 'SetAppSenders', name: 'shop', senders: ['no-reply@acme.dev'] },
        { _tag: 'SetAppViewers', name: 'shop', viewers: ['chris@example.com'] },
        { _tag: 'SetAppClient', clientId: 'client-shop', name: 'shop' }
      ]
    })
  ).toEqual({ body: null, status: 204 })
  expect(await json(deploy, 'GET', '/api/admin/state')).toEqual({
    body: { ...exampleState, apps: [shop], seriesProvider: 'resend' },
    status: 200
  })

  await json(deploy, 'POST', '/api/admin/changes', {
    changes: [
      { _tag: 'SetSeriesProvider', provider: null },
      { _tag: 'RemoveApp', name: 'shop' }
    ]
  })

  expect(await json(deploy, 'GET', '/api/admin/state')).toEqual({
    body: exampleState,
    status: 200
  })
})

test('an app name that is not valid is refused', async () => {
  const { json } = await setup(true)

  expect(
    await json(deploy, 'POST', '/api/admin/changes', {
      changes: [{ _tag: 'AddApp', domain: 'acme.dev', name: 'Shop!' }]
    })
  ).toEqual({
    body: {
      message:
        'The change list is not valid. Update the Courier Crow CLI and API to the same version.'
    },
    status: 422
  })
})

test('the version is dev when the Worker runs unbundled', async () => {
  const { json } = await setup()

  expect(await json(deploy, 'GET', '/api/admin/version')).toEqual({
    body: { version: 'dev' },
    status: 200
  })
})

test('a mailbox that does not exist cannot be purged', async () => {
  const { json } = await setup(true)

  expect(
    await json(deploy, 'DELETE', '/api/admin/mailboxes/nobody@acme.dev')
  ).toEqual({
    body: { message: 'nobody@acme.dev does not exist. Check the address.' },
    status: 404
  })
  expect(
    await json(deploy, 'DELETE', '/api/admin/mailboxes/not-an-address')
  ).toEqual({
    body: { message: 'not-an-address does not exist. Check the address.' },
    status: 404
  })
})

test('an active mailbox cannot be purged', async () => {
  const { json } = await setup(true)

  expect(
    await json(deploy, 'DELETE', '/api/admin/mailboxes/hello@acme.dev')
  ).toEqual({
    body: {
      message:
        'hello@acme.dev is still active. Remove it from mail.config.ts and deploy before purging.'
    },
    status: 409
  })
})

test('an archived mailbox is purged with its mail', async () => {
  const { json, run } = await setup(true)

  await run(
    Effect.gen(function* () {
      yield* seedMail('plain', 'hello@acme.dev')
      yield* seedMail('html-with-attachment', 'hello@acme.dev')
      yield* seedMail('same-subject', 'billing@acme.dev')
      yield* (yield* DirectoryRepository).applyChanges([
        { _tag: 'ArchiveMailbox', address: decodeEmail('hello@acme.dev') }
      ])
    })
  )

  const keys = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const rows = yield* sql<{ key: string }>`
        SELECT raw_key AS key FROM messages WHERE mailbox_address = 'hello@acme.dev'
      `

      return rows.map((row) => row.key)
    })
  )

  expect(
    await json(deploy, 'DELETE', '/api/admin/mailboxes/hello@acme.dev')
  ).toEqual({ body: { deletedMessages: 2, isFinished: true }, status: 200 })

  const after = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const store = yield* RawMailStore
      const stored: boolean[] = []

      for (const key of keys) {
        stored.push(Option.isSome(yield* store.get(key)))
      }

      const rows = yield* sql<{ mailbox_address: string }>`
        SELECT mailbox_address FROM messages
      `

      return { messages: rows.map((row) => row.mailbox_address), stored }
    })
  )

  expect(keys.length).toEqual(2)
  expect(after).toEqual({
    messages: ['billing@acme.dev'],
    stored: [false, false]
  })
})

test('one purge call stays within the queries of one invocation, and calls again until it is finished', async () => {
  const { json, run } = await setup(true)

  // 10,600 threads: more than one call deletes, and the costliest chunks,
  // since every table before threads is looked at first.
  await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* sql`
        WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 10600)
        INSERT INTO threads (id, mailbox_address, subject, last_message_at)
        SELECT 'thread-' || n, 'hello@acme.dev', 'Hello', '2026-01-01T00:00:00.000Z'
        FROM numbers
      `
      yield* (yield* DirectoryRepository).applyChanges([
        { _tag: 'ArchiveMailbox', address: decodeEmail('hello@acme.dev') }
      ])
    })
  )

  await run(resetStatementCount)

  const first = await json(deploy, 'DELETE', '/api/admin/mailboxes/hello@acme.dev')
  const statements = await run(statementCount)
  const second = await json(deploy, 'DELETE', '/api/admin/mailboxes/hello@acme.dev')
  const third = await json(deploy, 'DELETE', '/api/admin/mailboxes/hello@acme.dev')

  // 123: finding the mailbox, marking it purging (2), 20 chunks of 6.
  expect(statements).toBeLessThanOrEqual(queriesPerInvocation)
  expect({ first, second, third }).toEqual({
    first: { body: { deletedMessages: 0, isFinished: false }, status: 200 },
    second: { body: { deletedMessages: 0, isFinished: true }, status: 200 },
    third: {
      body: { message: 'hello@acme.dev does not exist. Check the address.' },
      status: 404
    }
  })
})

test('a mailbox that is being purged cannot be restored, and a purge run again finishes it', async () => {
  const { json, run } = await setup(true)
  const hello = decodeEmail('hello@acme.dev')

  // A purge that stopped after it marked the mailbox.
  await run(
    Effect.gen(function* () {
      const directory = yield* DirectoryRepository

      yield* seedMail('plain', 'hello@acme.dev')
      yield* directory.applyChanges([{ _tag: 'ArchiveMailbox', address: hello }])
      yield* directory.startPurge(hello)
    })
  )

  const restore = await json(deploy, 'POST', '/api/admin/changes', {
    changes: [
      { _tag: 'AddPerson', email: 'new@example.com', name: 'New' },
      { _tag: 'RestoreMailbox', address: 'hello@acme.dev' }
    ]
  })
  const state = await json(deploy, 'GET', '/api/admin/state')

  expect({
    restore,
    state: (state.body as typeof exampleState).mailboxes.map(
      (mailbox) => mailbox.state
    )
  }).toEqual({
    restore: {
      body: {
        message:
          'hello@acme.dev is being purged and cannot be restored. Run purge again to finish, then add the mailbox as new.'
      },
      status: 409
    },
    state: ['active', 'purging']
  })
  expect(
    await json(deploy, 'DELETE', '/api/admin/mailboxes/hello@acme.dev')
  ).toEqual({ body: { deletedMessages: 1, isFinished: true }, status: 200 })
})

test('mail to a mailbox that is being purged bounces', async () => {
  const { run } = await setup(true)
  const hello = decodeEmail('hello@acme.dev')

  const outcome = await run(
    Effect.gen(function* () {
      const directory = yield* DirectoryRepository

      yield* directory.applyChanges([{ _tag: 'ArchiveMailbox', address: hello }])
      yield* directory.startPurge(hello)

      return yield* seedMail('plain', 'hello@acme.dev')
    })
  )

  expect<unknown>(outcome).toEqual({
    _tag: 'Rejected',
    reason: 'No such mailbox: hello@acme.dev'
  })
})
