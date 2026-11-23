import { Effect } from 'effect'
import { expect, test } from 'bun:test'

import { validateMailConfig } from './config'
import { desiredState } from './desired-state'
import type { DesiredState } from './desired-state'
import { exampleConfig } from './example-config'
import { planChanges } from './changes'
import type { CurrentState } from './changes'

const desired = desiredState(
  await Effect.runPromise(validateMailConfig(exampleConfig))
)

function currentFrom(
  state: DesiredState,
  overrides: Partial<{ [key in keyof CurrentState]: unknown }> = {}
): CurrentState {
  return {
    domains: state.domains,
    mailboxes: state.mailboxes.map((mailbox) => ({
      ...mailbox,
      state: 'active' as const
    })),
    people: state.people,
    ...overrides
  } as CurrentState
}

const empty: CurrentState = { domains: [], mailboxes: [], people: [] }

test('plans everything for an empty current state', () => {
  expect<unknown>(planChanges(desired, empty)).toEqual([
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
  ])
})

test('plans nothing when current equals desired', () => {
  expect(planChanges(desired, currentFrom(desired))).toEqual([])
})

test('renames a person whose name changed', () => {
  const current = currentFrom(desired, {
    people: [
      { email: 'chris@example.com', name: 'Christopher' },
      { email: 'sam@example.com', name: 'Sam' }
    ]
  })

  expect<unknown>(planChanges(desired, current)).toEqual([
    { _tag: 'RenamePerson', email: 'chris@example.com', name: 'Chris' }
  ])
})

test('archives a removed mailbox and revokes its access', () => {
  const smaller: DesiredState = {
    ...desired,
    mailboxes: desired.mailboxes.filter(
      (mailbox) => mailbox.address === 'billing@acme.dev'
    )
  }

  expect<unknown>(planChanges(smaller, currentFrom(desired))).toEqual([
    {
      _tag: 'RevokeAccess',
      mailbox: 'hello@acme.dev',
      person: 'chris@example.com'
    },
    {
      _tag: 'RevokeAccess',
      mailbox: 'hello@acme.dev',
      person: 'sam@example.com'
    },
    { _tag: 'ArchiveMailbox', address: 'hello@acme.dev' }
  ])
})

test('restores an archived mailbox that is desired again', () => {
  const current = currentFrom(desired, {
    mailboxes: desired.mailboxes.map((mailbox) => ({
      ...mailbox,
      people: mailbox.address === 'hello@acme.dev' ? ['sam@example.com'] : [],
      state:
        mailbox.address === 'hello@acme.dev' ? 'archived' : ('active' as const)
    }))
  })

  expect<unknown>(planChanges(desired, current)).toEqual([
    { _tag: 'RestoreMailbox', address: 'hello@acme.dev' },
    {
      _tag: 'GrantAccess',
      mailbox: 'billing@acme.dev',
      person: 'chris@example.com'
    },
    {
      _tag: 'GrantAccess',
      mailbox: 'hello@acme.dev',
      person: 'chris@example.com'
    }
  ])
})

test('ignores an archived mailbox that is not desired', () => {
  const current = currentFrom(desired, {
    mailboxes: [
      ...desired.mailboxes.map((mailbox) => ({
        ...mailbox,
        state: 'active' as const
      })),
      {
        address: 'old@acme.dev',
        domain: 'acme.dev',
        people: [],
        state: 'archived'
      }
    ]
  })

  expect(planChanges(desired, current)).toEqual([])
})

test('archives the mailboxes of a removed domain, then removes it', () => {
  const none: DesiredState = { domains: [], mailboxes: [], people: [] }

  expect<unknown>(planChanges(none, currentFrom(desired))).toEqual([
    {
      _tag: 'RevokeAccess',
      mailbox: 'billing@acme.dev',
      person: 'chris@example.com'
    },
    {
      _tag: 'RevokeAccess',
      mailbox: 'hello@acme.dev',
      person: 'chris@example.com'
    },
    {
      _tag: 'RevokeAccess',
      mailbox: 'hello@acme.dev',
      person: 'sam@example.com'
    },
    { _tag: 'ArchiveMailbox', address: 'billing@acme.dev' },
    { _tag: 'ArchiveMailbox', address: 'hello@acme.dev' },
    { _tag: 'RemovePerson', email: 'chris@example.com' },
    { _tag: 'RemovePerson', email: 'sam@example.com' },
    { _tag: 'RemoveDomain', domain: 'acme.dev' }
  ])
})

test('revokes access for a removed person, then removes them', () => {
  const withoutSam: DesiredState = {
    ...desired,
    mailboxes: desired.mailboxes.map((mailbox) => ({
      ...mailbox,
      people: mailbox.people.filter((email) => email !== 'sam@example.com')
    })),
    people: desired.people.filter((person) => person.email !== 'sam@example.com')
  }

  expect<unknown>(planChanges(withoutSam, currentFrom(desired))).toEqual([
    {
      _tag: 'RevokeAccess',
      mailbox: 'hello@acme.dev',
      person: 'sam@example.com'
    },
    { _tag: 'RemovePerson', email: 'sam@example.com' }
  ])
})
