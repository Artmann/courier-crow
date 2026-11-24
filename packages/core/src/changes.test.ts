import { Effect, Schema } from 'effect'
import { expect, test } from 'bun:test'

import { DomainName, EmailAddress } from './addresses'
import { validateMailConfig } from './config'
import { desiredState } from './desired-state'
import type { DesiredState } from './desired-state'
import { exampleConfig } from './example-config'
import { planChanges } from './changes'
import type { CurrentState } from './changes'

const desired = desiredState(
  await Effect.runPromise(validateMailConfig(exampleConfig))
)

const domain = Schema.decodeUnknownSync(DomainName)
const email = Schema.decodeUnknownSync(EmailAddress)

function currentFrom(
  state: DesiredState,
  overrides: Partial<CurrentState> = {}
): CurrentState {
  return {
    domains: state.domains,
    mailboxes: state.mailboxes.map((mailbox) => ({
      ...mailbox,
      state: 'active' as const
    })),
    people: state.people,
    ...overrides
  }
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
      { email: email('chris@example.com'), name: 'Christopher' },
      { email: email('sam@example.com'), name: 'Sam' }
    ]
  })

  expect<unknown>(planChanges(desired, current)).toEqual([
    { _tag: 'RenamePerson', email: 'chris@example.com', name: 'Chris' }
  ])
})

test('archives a removed mailbox and keeps its access, so its mail stays readable', () => {
  const smaller: DesiredState = {
    ...desired,
    mailboxes: desired.mailboxes.filter(
      (mailbox) => mailbox.address === 'billing@acme.dev'
    )
  }

  expect<unknown>(planChanges(smaller, currentFrom(desired))).toEqual([
    { _tag: 'ArchiveMailbox', address: 'hello@acme.dev' }
  ])
})

test('plans nothing for an archived mailbox whose people are still in the config', () => {
  const smaller: DesiredState = {
    ...desired,
    mailboxes: desired.mailboxes.filter(
      (mailbox) => mailbox.address === 'billing@acme.dev'
    )
  }
  const current = currentFrom(desired, {
    mailboxes: currentFrom(desired).mailboxes.map((mailbox) => ({
      ...mailbox,
      state:
        mailbox.address === 'hello@acme.dev'
          ? ('archived' as const)
          : ('active' as const)
    }))
  })

  expect(planChanges(smaller, current)).toEqual([])
})

test('archives a mailbox and removes a person in one plan', () => {
  const smaller: DesiredState = {
    domains: desired.domains,
    mailboxes: desired.mailboxes.filter(
      (mailbox) => mailbox.address === 'billing@acme.dev'
    ),
    people: desired.people.filter((person) => person.email !== 'sam@example.com')
  }

  expect<unknown>(planChanges(smaller, currentFrom(desired))).toEqual([
    {
      _tag: 'RevokeAccess',
      mailbox: 'hello@acme.dev',
      person: 'sam@example.com'
    },
    { _tag: 'ArchiveMailbox', address: 'hello@acme.dev' },
    { _tag: 'RemovePerson', email: 'sam@example.com' }
  ])
})

test('restores an archived mailbox with a changed people list', () => {
  const onlyChris: DesiredState = {
    ...desired,
    mailboxes: desired.mailboxes.map((mailbox) => ({
      ...mailbox,
      people: [email('chris@example.com')]
    }))
  }
  const current = currentFrom(desired, {
    mailboxes: currentFrom(desired).mailboxes.map((mailbox) => ({
      ...mailbox,
      state:
        mailbox.address === 'hello@acme.dev'
          ? ('archived' as const)
          : ('active' as const)
    }))
  })

  expect<unknown>(planChanges(onlyChris, current)).toEqual([
    { _tag: 'RestoreMailbox', address: 'hello@acme.dev' },
    {
      _tag: 'RevokeAccess',
      mailbox: 'hello@acme.dev',
      person: 'sam@example.com'
    }
  ])
})

test('plans a restore for a mailbox that is being purged and is in the config again, and nothing when it is not', () => {
  const current = currentFrom(desired, {
    mailboxes: currentFrom(desired).mailboxes.map((mailbox) => ({
      ...mailbox,
      state:
        mailbox.address === 'hello@acme.dev'
          ? ('purging' as const)
          : ('active' as const)
    }))
  })
  const withoutHello: DesiredState = {
    ...desired,
    mailboxes: desired.mailboxes.filter(
      (mailbox) => mailbox.address !== 'hello@acme.dev'
    )
  }

  expect<unknown>(planChanges(desired, current)).toEqual([
    { _tag: 'RestoreMailbox', address: 'hello@acme.dev' }
  ])
  expect<unknown>(planChanges(withoutHello, current)).toEqual([])
})

test('restores an archived mailbox that is desired again', () => {
  const current = currentFrom(desired, {
    mailboxes: desired.mailboxes.map((mailbox) => ({
      ...mailbox,
      people:
        mailbox.address === 'hello@acme.dev' ? [email('sam@example.com')] : [],
      state:
        mailbox.address === 'hello@acme.dev'
          ? ('archived' as const)
          : ('active' as const)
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
        address: email('old@acme.dev'),
        domain: domain('acme.dev'),
        people: [],
        state: 'archived' as const
      }
    ]
  })

  expect(planChanges(desired, current)).toEqual([])
})

test('restores a mailbox and fixes its stored access', () => {
  const onlyChris: DesiredState = {
    ...desired,
    mailboxes: desired.mailboxes.map((mailbox) => ({
      ...mailbox,
      people: [email('chris@example.com')]
    }))
  }
  const current = currentFrom(desired, {
    mailboxes: [
      {
        address: email('billing@acme.dev'),
        domain: domain('acme.dev'),
        people: [email('chris@example.com')],
        state: 'active'
      },
      {
        address: email('hello@acme.dev'),
        domain: domain('acme.dev'),
        people: [email('sam@example.com')],
        state: 'archived'
      }
    ]
  })

  expect<unknown>(planChanges(onlyChris, current)).toEqual([
    { _tag: 'RestoreMailbox', address: 'hello@acme.dev' },
    {
      _tag: 'GrantAccess',
      mailbox: 'hello@acme.dev',
      person: 'chris@example.com'
    },
    {
      _tag: 'RevokeAccess',
      mailbox: 'hello@acme.dev',
      person: 'sam@example.com'
    }
  ])
})

test('revokes a removed person on an archived mailbox before removing them', () => {
  const withoutSam: DesiredState = {
    ...desired,
    mailboxes: desired.mailboxes.map((mailbox) => ({
      ...mailbox,
      people: mailbox.people.filter((person) => person !== 'sam@example.com')
    })),
    people: desired.people.filter((person) => person.email !== 'sam@example.com')
  }
  const base = currentFrom(desired)
  const current = currentFrom(desired, {
    mailboxes: [
      ...base.mailboxes,
      {
        address: email('old@acme.dev'),
        domain: domain('acme.dev'),
        people: [email('sam@example.com')],
        state: 'archived'
      }
    ]
  })

  expect<unknown>(planChanges(withoutSam, current)).toEqual([
    {
      _tag: 'RevokeAccess',
      mailbox: 'hello@acme.dev',
      person: 'sam@example.com'
    },
    {
      _tag: 'RevokeAccess',
      mailbox: 'old@acme.dev',
      person: 'sam@example.com'
    },
    { _tag: 'RemovePerson', email: 'sam@example.com' }
  ])
})

test('removes a domain but keeps its archived mailboxes', () => {
  const none: DesiredState = { domains: [], mailboxes: [], people: [] }
  const current: CurrentState = {
    domains: [domain('old.io')],
    mailboxes: [
      {
        address: email('info@old.io'),
        domain: domain('old.io'),
        people: [],
        state: 'archived'
      }
    ],
    people: []
  }

  expect<unknown>(planChanges(none, current)).toEqual([
    { _tag: 'RemoveDomain', domain: 'old.io' }
  ])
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
