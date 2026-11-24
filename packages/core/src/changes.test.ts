import { Effect, Schema } from 'effect'
import { describe, expect, test } from 'bun:test'

import { DomainName, EmailAddress } from './addresses'
import { validateMailConfig } from './config'
import { desiredState } from './desired-state'
import type { DesiredState } from './desired-state'
import { exampleConfig } from './example-config'
import { planChanges } from './changes'
import type { Change, CurrentState } from './changes'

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
    apps: state.apps.map((app) => ({ ...app, clientId: `client-${app.name}` })),
    domains: state.domains,
    mailboxes: state.mailboxes.map((mailbox) => ({
      ...mailbox,
      state: 'active' as const
    })),
    people: state.people,
    seriesProvider: state.seriesProvider,
    ...overrides
  }
}

const empty: CurrentState = {
  apps: [],
  domains: [],
  mailboxes: [],
  people: [],
  seriesProvider: null
}

const withShop = desiredState(
  await Effect.runPromise(
    validateMailConfig({
      ...exampleConfig,
      apps: {
        shop: {
          domain: 'acme.dev',
          senders: ['no-reply', 'receipts'],
          viewers: ['chris', 'sam']
        }
      }
    })
  )
)

// What the API does with each change, reduced to the state it reports.
function applyPlan(
  current: CurrentState,
  changes: readonly Change[]
): CurrentState {
  return changes.reduce<CurrentState>((state, change) => {
    switch (change._tag) {
      case 'AddApp':
        return state.apps.some((app) => app.name === change.name)
          ? {
              ...state,
              apps: state.apps.map((app) =>
                app.name === change.name ? { ...app, domain: change.domain } : app
              )
            }
          : {
              ...state,
              apps: [
                ...state.apps,
                {
                  clientId: null,
                  domain: change.domain,
                  name: change.name,
                  senders: [],
                  series: null,
                  viewers: []
                }
              ]
            }
      case 'AddDomain':
        return { ...state, domains: [...state.domains, change.domain].sort() }
      case 'AddMailbox':
        return {
          ...state,
          mailboxes: [
            ...state.mailboxes,
            {
              address: change.address,
              domain: change.domain,
              people: [],
              state: 'active'
            }
          ]
        }
      case 'AddPerson':
        return {
          ...state,
          people: [...state.people, { email: change.email, name: change.name }]
        }
      case 'ArchiveMailbox':
        return {
          ...state,
          mailboxes: state.mailboxes.map((mailbox) =>
            mailbox.address === change.address
              ? { ...mailbox, state: 'archived' }
              : mailbox
          )
        }
      case 'GrantAccess':
        return {
          ...state,
          mailboxes: state.mailboxes.map((mailbox) =>
            mailbox.address === change.mailbox
              ? { ...mailbox, people: [...mailbox.people, change.person].sort() }
              : mailbox
          )
        }
      case 'RemoveApp':
        return {
          ...state,
          apps: state.apps.filter((app) => app.name !== change.name)
        }
      case 'RemoveDomain':
        return {
          ...state,
          domains: state.domains.filter((domain) => domain !== change.domain)
        }
      case 'RemovePerson':
        return {
          ...state,
          apps: state.apps.map((app) => ({
            ...app,
            viewers: app.viewers.filter((viewer) => viewer !== change.email)
          })),
          people: state.people.filter((person) => person.email !== change.email)
        }
      case 'RenamePerson':
        return {
          ...state,
          people: state.people.map((person) =>
            person.email === change.email ? { ...person, name: change.name } : person
          )
        }
      case 'RestoreMailbox':
        return {
          ...state,
          mailboxes: state.mailboxes.map((mailbox) =>
            mailbox.address === change.address
              ? { ...mailbox, state: 'active' }
              : mailbox
          )
        }
      case 'RevokeAccess':
        return {
          ...state,
          mailboxes: state.mailboxes.map((mailbox) =>
            mailbox.address === change.mailbox
              ? {
                  ...mailbox,
                  people: mailbox.people.filter((person) => person !== change.person)
                }
              : mailbox
          )
        }
      case 'SetAppClient':
        return {
          ...state,
          apps: state.apps.map((app) =>
            app.name === change.name ? { ...app, clientId: change.clientId } : app
          )
        }
      case 'SetAppSenders':
        return {
          ...state,
          apps: state.apps.map((app) =>
            app.name === change.name ? { ...app, senders: change.senders } : app
          )
        }
      case 'SetAppSeries':
        return {
          ...state,
          apps: state.apps.map((app) =>
            app.name === change.name ? { ...app, series: change.series } : app
          )
        }
      case 'SetAppViewers':
        return {
          ...state,
          apps: state.apps.map((app) =>
            app.name === change.name ? { ...app, viewers: change.viewers } : app
          )
        }
      case 'SetSeriesProvider':
        return { ...state, seriesProvider: change.provider }
    }
  }, current)
}

// The state the API reports once the plan is applied, without client ids.
function reported(state: CurrentState): unknown {
  return {
    apps: [...state.apps]
      .sort((left, right) => (left.name < right.name ? -1 : 1))
      .map(({ clientId: _clientId, ...app }) => app),
    domains: state.domains,
    mailboxes: state.mailboxes
      .filter((mailbox) => mailbox.state === 'active')
      .map(({ state: _state, ...mailbox }) => mailbox),
    people: state.people,
    seriesProvider: state.seriesProvider
  }
}

const withSeries: DesiredState = desiredState(
  await Effect.runPromise(
    validateMailConfig({
      ...exampleConfig,
      apps: {
        shop: {
          domain: 'acme.dev',
          senders: ['no-reply', 'hello'],
          series: { from: 'hello', postalAddress: 'Acme, 1 Main St, Dublin' },
          viewers: ['chris']
        }
      },
      series: { provider: 'resend' }
    })
  )
)

describe('series', () => {
  test('sets the provider and the series of a new app right after adding it', () => {
    expect<unknown>(planChanges(withSeries, currentFrom(desired))).toEqual([
      { _tag: 'AddApp', domain: 'acme.dev', name: 'shop' },
      { _tag: 'SetSeriesProvider', provider: 'resend' },
      {
        _tag: 'SetAppSeries',
        name: 'shop',
        series: { from: 'hello@acme.dev', postalAddress: 'Acme, 1 Main St, Dublin' }
      },
      {
        _tag: 'SetAppSenders',
        name: 'shop',
        senders: ['hello@acme.dev', 'no-reply@acme.dev']
      },
      { _tag: 'SetAppViewers', name: 'shop', viewers: ['chris@example.com'] }
    ])
  })

  test('plans nothing when the series match', () => {
    expect(planChanges(withSeries, currentFrom(withSeries))).toEqual([])
  })

  test('changes the postal address', () => {
    const moved: DesiredState = {
      ...withSeries,
      apps: withSeries.apps.map((app) => ({
        ...app,
        series: { from: email('hello@acme.dev'), postalAddress: 'Acme, 2 Main St' }
      }))
    }

    expect<unknown>(planChanges(moved, currentFrom(withSeries))).toEqual([
      {
        _tag: 'SetAppSeries',
        name: 'shop',
        series: { from: 'hello@acme.dev', postalAddress: 'Acme, 2 Main St' }
      }
    ])
  })

  test('removes the series and the provider', () => {
    const without: DesiredState = {
      ...withSeries,
      apps: withSeries.apps.map((app) => ({ ...app, series: null })),
      seriesProvider: null
    }

    expect<unknown>(planChanges(without, currentFrom(withSeries))).toEqual([
      { _tag: 'SetSeriesProvider', provider: null },
      { _tag: 'SetAppSeries', name: 'shop', series: null }
    ])
  })

  test('does not set series on an app that is removed', () => {
    expect<unknown>(planChanges(desired, currentFrom(withSeries))).toEqual([
      { _tag: 'SetSeriesProvider', provider: null },
      { _tag: 'RemoveApp', name: 'shop' }
    ])
  })

  test.each([
    ['nothing', empty, withSeries],
    ['no series', currentFrom(withShop), withSeries],
    ['series', currentFrom(withSeries), withShop],
    ['series', currentFrom(withSeries), desired]
  ])('applying the plan to a state with %s gives the desired state', (_name, current, wanted) => {
    const next = applyPlan(current, planChanges(wanted, current))

    expect(reported(next)).toEqual(reported(currentFrom(wanted)))
    expect(planChanges(wanted, next)).toEqual([])
  })
})

describe('apps', () => {
  test('adds an app after the mailboxes and before access', () => {
    expect<unknown>(planChanges(withShop, empty)).toEqual([
      { _tag: 'AddDomain', domain: 'acme.dev' },
      { _tag: 'AddPerson', email: 'chris@example.com', name: 'Chris' },
      { _tag: 'AddPerson', email: 'sam@example.com', name: 'Sam' },
      { _tag: 'AddMailbox', address: 'billing@acme.dev', domain: 'acme.dev' },
      { _tag: 'AddMailbox', address: 'hello@acme.dev', domain: 'acme.dev' },
      { _tag: 'AddApp', domain: 'acme.dev', name: 'shop' },
      {
        _tag: 'SetAppSenders',
        name: 'shop',
        senders: ['no-reply@acme.dev', 'receipts@acme.dev']
      },
      {
        _tag: 'SetAppViewers',
        name: 'shop',
        viewers: ['chris@example.com', 'sam@example.com']
      },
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

  test('adds an app without viewers with its senders only', () => {
    const noViewers: DesiredState = {
      ...withShop,
      apps: withShop.apps.map((app) => ({ ...app, viewers: [] }))
    }

    expect<unknown>(planChanges(noViewers, currentFrom(desired))).toEqual([
      { _tag: 'AddApp', domain: 'acme.dev', name: 'shop' },
      {
        _tag: 'SetAppSenders',
        name: 'shop',
        senders: ['no-reply@acme.dev', 'receipts@acme.dev']
      }
    ])
  })

  test('plans nothing for an app that matches, whatever its client id', () => {
    const current = currentFrom(withShop, {
      apps: withShop.apps.map((app) => ({ ...app, clientId: null }))
    })

    expect(planChanges(withShop, currentFrom(withShop))).toEqual([])
    expect(planChanges(withShop, current)).toEqual([])
  })

  test('changes the senders of an app', () => {
    const fewer: DesiredState = {
      ...withShop,
      apps: withShop.apps.map((app) => ({
        ...app,
        senders: [email('no-reply@acme.dev')]
      }))
    }

    expect<unknown>(planChanges(fewer, currentFrom(withShop))).toEqual([
      { _tag: 'SetAppSenders', name: 'shop', senders: ['no-reply@acme.dev'] }
    ])
  })

  test('changes the viewers of an app', () => {
    const onlySam: DesiredState = {
      ...withShop,
      apps: withShop.apps.map((app) => ({
        ...app,
        viewers: [email('sam@example.com')]
      }))
    }

    expect<unknown>(planChanges(onlySam, currentFrom(withShop))).toEqual([
      { _tag: 'SetAppViewers', name: 'shop', viewers: ['sam@example.com'] }
    ])
  })

  test('removes an app before people', () => {
    expect<unknown>(planChanges(desired, currentFrom(withShop))).toEqual([
      { _tag: 'RemoveApp', name: 'shop' }
    ])
  })

  const withoutSam: DesiredState = {
    apps: withShop.apps.map((app) => ({
      ...app,
      viewers: [email('chris@example.com')]
    })),
    domains: withShop.domains,
    mailboxes: withShop.mailboxes.map((mailbox) => ({
      ...mailbox,
      people: mailbox.people.filter((person) => person !== 'sam@example.com')
    })),
    people: withShop.people.filter((person) => person.email !== 'sam@example.com'),
    seriesProvider: null
  }

  test('takes a removed person off the viewers before removing them', () => {
    expect<unknown>(planChanges(withoutSam, currentFrom(withShop))).toEqual([
      { _tag: 'SetAppViewers', name: 'shop', viewers: ['chris@example.com'] },
      {
        _tag: 'RevokeAccess',
        mailbox: 'hello@acme.dev',
        person: 'sam@example.com'
      },
      { _tag: 'RemovePerson', email: 'sam@example.com' }
    ])
  })

  test.each([
    ['nothing', empty, withShop],
    ['no apps', currentFrom(desired), withShop],
    ['an app', currentFrom(withShop), desired],
    ['an app and a viewer who leaves', currentFrom(withShop), withoutSam]
  ])('applying the plan to a state with %s gives the desired state', (_name, current, wanted) => {
    const next = applyPlan(current, planChanges(wanted, current))

    expect(reported(next)).toEqual(reported(currentFrom(wanted)))
    expect(planChanges(wanted, next)).toEqual([])
  })
})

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
    apps: [],
    domains: desired.domains,
    mailboxes: desired.mailboxes.filter(
      (mailbox) => mailbox.address === 'billing@acme.dev'
    ),
    people: desired.people.filter((person) => person.email !== 'sam@example.com'),
    seriesProvider: null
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

test('plans nothing for a mailbox that is being purged, whether it is in the config or not', () => {
  const current = currentFrom(desired, {
    mailboxes: currentFrom(desired).mailboxes.map((mailbox) => ({
      ...mailbox,
      people: mailbox.address === 'hello@acme.dev' ? [] : mailbox.people,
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

  expect<unknown>(planChanges(desired, current)).toEqual([])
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
  const none: DesiredState = { ...empty, apps: [] }
  const current: CurrentState = {
    ...empty,
    domains: [domain('old.io')],
    mailboxes: [
      {
        address: email('info@old.io'),
        domain: domain('old.io'),
        people: [],
        state: 'archived'
      }
    ]
  }

  expect<unknown>(planChanges(none, current)).toEqual([
    { _tag: 'RemoveDomain', domain: 'old.io' }
  ])
})

test('archives the mailboxes of a removed domain, then removes it', () => {
  const none: DesiredState = { ...empty, apps: [] }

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
