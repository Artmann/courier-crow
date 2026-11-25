import { expect, test } from 'bun:test'
import { Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { DomainName, EmailAddress } from '@couriercrow/core'
import type { Change } from '@couriercrow/core'

import {
  DirectoryRepository,
  MailboxBeingPurged,
  MailboxNotArchived,
  MailboxNotFound
} from './directory-repository'
import { seedExampleDirectory, TestDatabase } from './test-database'

const layer = DirectoryRepository.layer.pipe(Layer.provideMerge(TestDatabase))

const decodeDomain = Schema.decodeUnknownSync(DomainName)
const decodeEmail = Schema.decodeUnknownSync(EmailAddress)
const acme = decodeDomain('acme.dev')
const billing = decodeEmail('billing@acme.dev')
const chris = decodeEmail('chris@example.com')
const hello = decodeEmail('hello@acme.dev')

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
  seriesProvider: null
}

function run<Value, Failure>(
  program: Effect.Effect<Value, Failure, DirectoryRepository | SqlClient>
): Promise<Value> {
  return Effect.runPromise(
    Effect.scoped(
      program.pipe(Effect.provide(layer))
    ) as Effect.Effect<Value, Failure, never>
  )
}

test('applying the example plan gives the example current state', async () => {
  const state = await run(
    Effect.gen(function* () {
      yield* seedExampleDirectory

      return yield* (yield* DirectoryRepository).currentState()
    })
  )

  expect<unknown>(state).toEqual(exampleState)
})

test('applying the same changes twice changes nothing', async () => {
  const changes: readonly Change[] = [
    { _tag: 'AddDomain', domain: acme },
    { _tag: 'AddPerson', email: chris, name: 'Chris' },
    { _tag: 'AddMailbox', address: hello, domain: acme },
    { _tag: 'GrantAccess', mailbox: hello, person: chris },
    { _tag: 'ArchiveMailbox', address: hello },
    { _tag: 'RemoveDomain', domain: decodeDomain('other.dev') }
  ]

  const states = await run(
    Effect.gen(function* () {
      const repository = yield* DirectoryRepository

      yield* repository.applyChanges(changes)
      const first = yield* repository.currentState()
      yield* repository.applyChanges(changes)
      const second = yield* repository.currentState()

      return { first, second }
    })
  )

  expect<unknown>(states.second).toEqual(states.first)
  expect<unknown>(states.second).toEqual({
    apps: [],
    domains: ['acme.dev'],
    mailboxes: [
      {
        address: 'hello@acme.dev',
        domain: 'acme.dev',
        people: ['chris@example.com'],
        state: 'archived'
      }
    ],
    people: [{ email: 'chris@example.com', name: 'Chris' }],
    seriesProvider: null
  })
})

test('an archived mailbox is no longer active and can be restored', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* DirectoryRepository

      yield* seedExampleDirectory
      yield* repository.applyChanges([
        { _tag: 'ArchiveMailbox', address: billing }
      ])
      const archived = yield* repository.findActiveMailbox(billing)
      const other = yield* repository.findActiveMailbox(hello)

      yield* repository.applyChanges([
        { _tag: 'RestoreMailbox', address: billing }
      ])
      const restored = yield* repository.findActiveMailbox(billing)

      return { archived, other, restored }
    })
  )

  expect<unknown>(result).toEqual({
    archived: Option.none(),
    other: Option.some({ address: hello }),
    restored: Option.some({ address: billing })
  })
})

test('removing a person also removes their access', async () => {
  const state = await run(
    Effect.gen(function* () {
      const repository = yield* DirectoryRepository

      yield* seedExampleDirectory
      yield* repository.applyChanges([{ _tag: 'RemovePerson', email: chris }])

      return yield* repository.currentState()
    })
  )

  expect<unknown>(state).toEqual({
    ...exampleState,
    mailboxes: [
      { ...exampleState.mailboxes[0], people: [] },
      { ...exampleState.mailboxes[1], people: ['sam@example.com'] }
    ],
    people: [{ email: 'sam@example.com', name: 'Sam' }]
  })
})

test('purging an active mailbox fails with MailboxNotArchived', async () => {
  const error = await run(
    Effect.gen(function* () {
      yield* seedExampleDirectory

      return yield* Effect.flip((yield* DirectoryRepository).startPurge(hello))
    })
  )

  expect<unknown>(error).toEqual(new MailboxNotArchived({ address: hello }))
})

test('purging a mailbox that does not exist fails with MailboxNotFound', async () => {
  const error = await run(
    Effect.gen(function* () {
      yield* seedExampleDirectory

      return yield* Effect.flip(
        (yield* DirectoryRepository).startPurge(decodeEmail('nobody@acme.dev'))
      )
    })
  )

  expect<unknown>(error).toEqual(
    new MailboxNotFound({ address: decodeEmail('nobody@acme.dev') })
  )
})

test('a mailbox that is being purged is not restored', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* DirectoryRepository

      yield* seedExampleDirectory
      yield* repository.applyChanges([
        { _tag: 'ArchiveMailbox', address: billing }
      ])
      yield* repository.startPurge(billing)

      return {
        error: yield* Effect.flip(
          repository.applyChanges([{ _tag: 'RestoreMailbox', address: billing }])
        ),
        state: yield* repository.findMailbox(billing)
      }
    })
  )

  expect<unknown>(result).toEqual({
    error: new MailboxBeingPurged({ address: billing }),
    state: Option.some('purging')
  })
})

test('findMailbox tells the state of a mailbox', async () => {
  const states = await run(
    Effect.gen(function* () {
      const repository = yield* DirectoryRepository

      yield* seedExampleDirectory
      yield* repository.applyChanges([
        { _tag: 'ArchiveMailbox', address: billing }
      ])

      return {
        active: yield* repository.findMailbox(hello),
        archived: yield* repository.findMailbox(billing),
        missing: yield* repository.findMailbox(decodeEmail('nobody@acme.dev'))
      }
    })
  )

  expect<unknown>(states).toEqual({
    active: Option.some('active'),
    archived: Option.some('archived'),
    missing: Option.none()
  })
})

test('purging an archived mailbox removes its rows', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* DirectoryRepository
      const sql = yield* SqlClient

      yield* seedExampleDirectory
      yield* repository.applyChanges([
        { _tag: 'ArchiveMailbox', address: billing }
      ])
      yield* repository.startPurge(billing)
      const purging = yield* repository.currentState()
      const chunk = yield* repository.purgeChunk(billing)
      const finished = yield* repository.finishPurge(billing)
      const state = yield* repository.currentState()
      const access = yield* sql<{ mailbox_address: string }>`
        SELECT mailbox_address FROM mailbox_access
      `

      return {
        access,
        chunk,
        finished,
        purging: purging.mailboxes.map((mailbox) => mailbox.state),
        state
      }
    })
  )

  expect<unknown>(result).toEqual({
    access: [
      { mailbox_address: 'hello@acme.dev' },
      { mailbox_address: 'hello@acme.dev' }
    ],
    chunk: { deletedMessages: 0, isEmpty: true },
    finished: true,
    purging: ['purging', 'active'],
    state: {
      ...exampleState,
      mailboxes: [exampleState.mailboxes[1]]
    }
  })
})

test('archiving acts only on an active mailbox, so a purging one stays purging', async () => {
  const states = await run(
    Effect.gen(function* () {
      const repository = yield* DirectoryRepository

      yield* seedExampleDirectory
      yield* repository.applyChanges([{ _tag: 'ArchiveMailbox', address: billing }])
      yield* repository.startPurge(billing)
      yield* repository.applyChanges([{ _tag: 'ArchiveMailbox', address: billing }])

      return (yield* repository.currentState()).mailboxes.map(
        (mailbox) => mailbox.state
      )
    })
  )

  expect(states).toEqual(['purging', 'active'])
})

const noReply = decodeEmail('no-reply@acme.dev')
const receipts = decodeEmail('receipts@acme.dev')
const sam = decodeEmail('sam@example.com')

const appChanges: readonly Change[] = [
  { _tag: 'AddApp', domain: acme, name: 'shop' },
  { _tag: 'AddApp', domain: acme, name: 'blog' },
  { _tag: 'SetAppSenders', name: 'shop', senders: [receipts, noReply] },
  { _tag: 'SetAppViewers', name: 'shop', viewers: [sam, chris] },
  { _tag: 'SetAppSenders', name: 'blog', senders: [noReply] },
  { _tag: 'SetAppClient', clientId: 'client-shop', name: 'shop' }
]

const appState = [
  {
    clientId: null,
    domain: 'acme.dev',
    name: 'blog',
    senders: ['no-reply@acme.dev'],
    series: null,
    viewers: []
  },
  {
    clientId: 'client-shop',
    domain: 'acme.dev',
    name: 'shop',
    senders: ['no-reply@acme.dev', 'receipts@acme.dev'],
    series: null,
    viewers: ['chris@example.com', 'sam@example.com']
  }
]

test('series settings and the provider are stored, replaced and taken away', async () => {
  const series = { from: noReply, postalAddress: 'Acme, 1 Main St, Dublin' }

  const states = await run(
    Effect.gen(function* () {
      const repository = yield* DirectoryRepository

      yield* seedExampleDirectory
      yield* repository.applyChanges([
        ...appChanges,
        { _tag: 'SetSeriesProvider', provider: 'resend' },
        { _tag: 'SetAppSeries', name: 'shop', series },
        { _tag: 'SetAppSeries', name: 'missing', series }
      ])
      const set = yield* repository.currentState()

      yield* repository.applyChanges([
        { _tag: 'SetAppSeries', name: 'shop', series: { ...series, postalAddress: 'Acme, 2 Main St' } }
      ])
      const changed = yield* repository.currentState()

      yield* repository.applyChanges([
        { _tag: 'SetSeriesProvider', provider: null },
        { _tag: 'SetAppSeries', name: 'shop', series: null }
      ])
      const removed = yield* repository.currentState()

      return [set, changed, removed].map((state) => ({
        provider: state.seriesProvider,
        series: state.apps.map((app) => [app.name, app.series])
      }))
    })
  )

  expect<unknown>(states).toEqual([
    {
      provider: 'resend',
      series: [
        ['blog', null],
        ['shop', { from: 'no-reply@acme.dev', postalAddress: 'Acme, 1 Main St, Dublin' }]
      ]
    },
    {
      provider: 'resend',
      series: [
        ['blog', null],
        ['shop', { from: 'no-reply@acme.dev', postalAddress: 'Acme, 2 Main St' }]
      ]
    },
    { provider: null, series: [['blog', null], ['shop', null]] }
  ])
})

test('apps are stored with their senders, viewers and client id, and twice is the same as once', async () => {
  const states = await run(
    Effect.gen(function* () {
      const repository = yield* DirectoryRepository

      yield* seedExampleDirectory
      yield* repository.applyChanges(appChanges)
      const first = yield* repository.currentState()
      yield* repository.applyChanges(appChanges)
      const second = yield* repository.currentState()

      return { first, second }
    })
  )

  expect<unknown>(states).toEqual({
    first: { ...exampleState, apps: appState },
    second: { ...exampleState, apps: appState }
  })
})

test('setting senders and viewers replaces the lists, and an app added again moves domain and keeps its client id', async () => {
  const other = decodeDomain('other.dev')

  const state = await run(
    Effect.gen(function* () {
      const repository = yield* DirectoryRepository

      yield* seedExampleDirectory
      yield* repository.applyChanges([
        ...appChanges,
        { _tag: 'AddDomain', domain: other },
        { _tag: 'AddApp', domain: other, name: 'shop' },
        {
          _tag: 'SetAppSenders',
          name: 'shop',
          senders: [decodeEmail('hi@other.dev')]
        },
        { _tag: 'SetAppViewers', name: 'shop', viewers: [] },
        { _tag: 'SetAppViewers', name: 'missing', viewers: [chris] },
        { _tag: 'SetAppSenders', name: 'missing', senders: [noReply] },
        { _tag: 'SetAppClient', clientId: 'client-missing', name: 'missing' }
      ])

      return yield* repository.currentState()
    })
  )

  expect<unknown>(state.apps).toEqual([
    appState[0],
    {
      clientId: 'client-shop',
      domain: 'other.dev',
      name: 'shop',
      senders: ['hi@other.dev'],
      series: null,
      viewers: []
    }
  ])
})

test('removing an app deletes its senders and viewers and keeps its log', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* DirectoryRepository
      const sql = yield* SqlClient

      yield* seedExampleDirectory
      yield* repository.applyChanges(appChanges)
      yield* sql`
        INSERT INTO transactional_messages (
          id, app_name, idempotency_key, content_hash, from_address,
          to_address, subject, template_name, state, created_at, queued_at
        ) VALUES (
          'message-1', 'shop', 'key-1', 'hash', 'no-reply@acme.dev',
          'kim@example.com', 'Welcome', 'welcome', 'sent',
          '2026-11-24T10:00:00.000Z', '2026-11-24T10:00:00.000Z'
        )
      `
      yield* repository.applyChanges([{ _tag: 'RemoveApp', name: 'shop' }])
      yield* repository.applyChanges([{ _tag: 'RemoveApp', name: 'shop' }])

      const senders = yield* sql`SELECT * FROM app_senders WHERE app_name = 'shop'`
      const viewers = yield* sql`SELECT * FROM app_viewers WHERE app_name = 'shop'`
      const log = yield* sql<{ id: string }>`SELECT id FROM transactional_messages`

      return {
        apps: (yield* repository.currentState()).apps,
        log,
        senders,
        viewers
      }
    })
  )

  expect<unknown>(result).toEqual({
    apps: [appState[0]],
    log: [{ id: 'message-1' }],
    senders: [],
    viewers: []
  })
})

test('a client id is used by one app only; the changes before the clash stay applied', async () => {
  const result = await run(
    Effect.gen(function* () {
      const repository = yield* DirectoryRepository

      yield* seedExampleDirectory

      const failed = yield* repository
        .applyChanges([
          ...appChanges,
          { _tag: 'SetAppClient', clientId: 'client-shop', name: 'blog' }
        ])
        .pipe(Effect.flip, Effect.map((error) => error._tag))

      return { apps: (yield* repository.currentState()).apps, failed }
    })
  )

  expect<unknown>(result).toEqual({ apps: appState, failed: 'SqlError' })
})

test('removing a person takes them off the viewers of every app', async () => {
  const apps = await run(
    Effect.gen(function* () {
      const repository = yield* DirectoryRepository

      yield* seedExampleDirectory
      yield* repository.applyChanges(appChanges)
      yield* repository.applyChanges([{ _tag: 'RemovePerson', email: sam }])

      return (yield* repository.currentState()).apps
    })
  )

  expect<unknown>(apps).toEqual([
    appState[0],
    { ...appState[1], viewers: ['chris@example.com'] }
  ])
})
