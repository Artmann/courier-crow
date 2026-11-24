import { expect, test } from 'bun:test'
import { Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { DomainName, EmailAddress } from '@mailbox/core'
import type { Change } from '@mailbox/core'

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
  ]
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
    people: [{ email: 'chris@example.com', name: 'Chris' }]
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
