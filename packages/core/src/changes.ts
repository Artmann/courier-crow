import { Schema } from 'effect'

import { DomainName, EmailAddress, StoredEmailAddress } from './addresses'
import type { DesiredState } from './desired-state'

// The name of an app in mail.config.ts: lower-case letters, digits and dashes.
export const AppName = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(/^[a-z0-9-]+$/, {
      message: 'Expected an app name of lower-case letters, digits and dashes'
    }),
    Schema.isMaxLength(100)
  )
)

// The postal address goes on one line of every series mail's footer.
export const AppSeriesSettings = Schema.Struct({
  from: EmailAddress,
  postalAddress: Schema.String.pipe(
    Schema.check(Schema.isMinLength(1), Schema.isMaxLength(300))
  )
})

export type AppSeriesSettings = typeof AppSeriesSettings.Type

export const SeriesProviderName = Schema.Literal('resend')

// Addresses in the state are as the API stored them: an address that an
// older, looser pattern let in is passed on as it is, and the plan removes it
// like any other.
export const CurrentState = Schema.Struct({
  apps: Schema.Array(
    Schema.Struct({
      // The client id of the app's Access service token. Null until deploy
      // has created the token and told the API.
      clientId: Schema.NullOr(Schema.String),
      domain: DomainName,
      name: AppName,
      senders: Schema.Array(StoredEmailAddress),
      // Null: the app cannot enrol people in series.
      series: Schema.NullOr(
        Schema.Struct({
          from: StoredEmailAddress,
          postalAddress: AppSeriesSettings.fields.postalAddress
        })
      ),
      viewers: Schema.Array(StoredEmailAddress)
    })
  ),
  domains: Schema.Array(DomainName),
  mailboxes: Schema.Array(
    Schema.Struct({
      address: StoredEmailAddress,
      domain: DomainName,
      people: Schema.Array(StoredEmailAddress),
      // purging: `mailbox purge` started deleting it and has not finished.
      state: Schema.Literals(['active', 'archived', 'purging'])
    })
  ),
  people: Schema.Array(
    Schema.Struct({ email: StoredEmailAddress, name: Schema.String })
  ),
  seriesProvider: Schema.NullOr(SeriesProviderName)
})
export type CurrentState = typeof CurrentState.Type

// What GET /api/admin/state answers: the state, and whether the Worker has
// the series provider's key. Never the key itself.
// hasEnrollments: any app ever enrolled anyone. unsubscribePageNeededUntil:
// mail already sent (or still to go out) links to the unsubscribe page until
// then; null when nothing does.
export const AdminState = Schema.Struct({
  ...CurrentState.fields,
  hasEnrollments: Schema.Boolean,
  hasSeriesProviderKey: Schema.Boolean,
  unsubscribePageNeededUntil: Schema.NullOr(Schema.String)
})
export type AdminState = typeof AdminState.Type

// The changes that only take something away name it as stored (see
// CurrentState); the rest take only addresses today's pattern accepts.
export const Change = Schema.Union([
  // An upsert: an app that is there already moves to the domain.
  Schema.TaggedStruct('AddApp', { domain: DomainName, name: AppName }),
  Schema.TaggedStruct('AddDomain', { domain: DomainName }),
  Schema.TaggedStruct('AddMailbox', {
    address: EmailAddress,
    domain: DomainName
  }),
  Schema.TaggedStruct('AddPerson', { email: EmailAddress, name: Schema.String }),
  Schema.TaggedStruct('ArchiveMailbox', { address: StoredEmailAddress }),
  Schema.TaggedStruct('GrantAccess', {
    mailbox: EmailAddress,
    person: EmailAddress
  }),
  // The app's log rows are kept.
  Schema.TaggedStruct('RemoveApp', { name: AppName }),
  Schema.TaggedStruct('RemoveDomain', { domain: DomainName }),
  Schema.TaggedStruct('RemovePerson', { email: StoredEmailAddress }),
  Schema.TaggedStruct('RenamePerson', {
    email: EmailAddress,
    name: Schema.String
  }),
  Schema.TaggedStruct('RestoreMailbox', { address: EmailAddress }),
  Schema.TaggedStruct('RevokeAccess', {
    mailbox: StoredEmailAddress,
    person: StoredEmailAddress
  }),
  // Which Access service token the app sends with. Only deploy and
  // rotate-app-secret post it; planChanges never does.
  Schema.TaggedStruct('SetAppClient', {
    clientId: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
    name: AppName
  }),
  // The full list, replacing what the app had.
  Schema.TaggedStruct('SetAppSenders', {
    name: AppName,
    senders: Schema.Array(EmailAddress)
  }),
  // Null takes series away from the app; enrolments already made stop
  // sending.
  Schema.TaggedStruct('SetAppSeries', {
    name: AppName,
    series: Schema.NullOr(AppSeriesSettings)
  }),
  Schema.TaggedStruct('SetAppViewers', {
    name: AppName,
    viewers: Schema.Array(EmailAddress)
  }),
  // The provider of the whole deployment. Null when no series are set up.
  Schema.TaggedStruct('SetSeriesProvider', {
    provider: Schema.NullOr(SeriesProviderName)
  })
])
export type Change = typeof Change.Type

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

// The same values, in any order.
function sameList(left: readonly string[], right: readonly string[]): boolean {
  const rightSet = new Set(right)

  return (
    left.length === rightSet.size &&
    new Set(left).size === left.length &&
    left.every((value) => rightSet.has(value))
  )
}

function sorted<Item>(
  items: readonly Item[],
  key: (item: Item) => string
): Item[] {
  return [...items].sort((left, right) => compare(key(left), key(right)))
}

export function planChanges(
  desired: DesiredState,
  current: CurrentState
): readonly Change[] {
  const currentDomains = new Set<string>(current.domains)
  const currentMailboxes = new Map(
    current.mailboxes.map((mailbox) => [mailbox.address, mailbox])
  )
  const currentPeople = new Map(
    current.people.map((person) => [person.email, person])
  )
  const desiredDomains = new Set<string>(desired.domains)
  const desiredMailboxes = new Map(
    desired.mailboxes.map((mailbox) => [mailbox.address, mailbox])
  )
  const desiredPeople = new Map(
    desired.people.map((person) => [person.email, person])
  )

  const addDomains = desired.domains
    .filter((domain) => !currentDomains.has(domain))
    .map((domain) => ({ _tag: 'AddDomain' as const, domain }))

  const addPeople = desired.people
    .filter((person) => !currentPeople.has(person.email))
    .map((person) => ({
      _tag: 'AddPerson' as const,
      email: person.email,
      name: person.name
    }))

  const renamePeople = desired.people.flatMap((person) => {
    const existing = currentPeople.get(person.email)

    return existing !== undefined && existing.name !== person.name
      ? [
          {
            _tag: 'RenamePerson' as const,
            email: person.email,
            name: person.name
          }
        ]
      : []
  })

  const addMailboxes = desired.mailboxes
    .filter((mailbox) => !currentMailboxes.has(mailbox.address))
    .map((mailbox) => ({
      _tag: 'AddMailbox' as const,
      address: mailbox.address,
      domain: mailbox.domain
    }))

  // A mailbox that is being purged gets no changes at all: the CLI shows it
  // and blocks a deploy that has it in the config until the purge finishes.
  const isPurging = (address: EmailAddress) =>
    currentMailboxes.get(address)?.state === 'purging'

  const restoreMailboxes = desired.mailboxes
    .filter(
      (mailbox) => currentMailboxes.get(mailbox.address)?.state === 'archived'
    )
    .map((mailbox) => ({
      _tag: 'RestoreMailbox' as const,
      address: mailbox.address
    }))

  // Access changes for mailboxes that are active after the plan. An archived
  // mailbox keeps the access of people who are still in the config, so its
  // mail stays readable; only removing a person takes access away.
  const grantAccess = desired.mailboxes.flatMap((mailbox) => {
    if (isPurging(mailbox.address)) {
      return []
    }

    const existing = new Set<string>(
      currentMailboxes.get(mailbox.address)?.people ?? []
    )

    return mailbox.people
      .filter((person) => !existing.has(person))
      .map((person) => ({
        _tag: 'GrantAccess' as const,
        mailbox: mailbox.address,
        person
      }))
  })

  const revokeCandidates = [
    ...desired.mailboxes.flatMap((mailbox) => {
      if (isPurging(mailbox.address)) {
        return []
      }

      const wanted = new Set<string>(mailbox.people)

      return (currentMailboxes.get(mailbox.address)?.people ?? [])
        .filter((person) => !wanted.has(person))
        .map((person) => ({
          _tag: 'RevokeAccess' as const,
          mailbox: mailbox.address,
          person
        }))
    }),
    // A removed person loses access everywhere, archived mailboxes included.
    ...current.mailboxes.flatMap((mailbox) =>
      mailbox.people
        .filter((person) => !desiredPeople.has(person))
        .map((person) => ({
          _tag: 'RevokeAccess' as const,
          mailbox: mailbox.address,
          person
        }))
    )
  ]

  const revokeAccess = [
    ...new Map(
      revokeCandidates.map((change) => [
        `${change.mailbox}\n${change.person}`,
        change
      ])
    ).values()
  ]

  const archiveMailboxes = current.mailboxes
    .filter(
      (mailbox) =>
        mailbox.state === 'active' && !desiredMailboxes.has(mailbox.address)
    )
    .map((mailbox) => ({
      _tag: 'ArchiveMailbox' as const,
      address: mailbox.address
    }))

  const removePeople = current.people
    .filter((person) => !desiredPeople.has(person.email))
    .map((person) => ({ _tag: 'RemovePerson' as const, email: person.email }))

  const currentApps = new Map(current.apps.map((app) => [app.name, app]))
  const desiredApps = new Set(desired.apps.map((app) => app.name))

  // An app whose domain changed is added again: AddApp is an upsert and
  // keeps the app's client id.
  const addApps = desired.apps
    .filter((app) => currentApps.get(app.name)?.domain !== app.domain)
    .map((app) => ({ _tag: 'AddApp' as const, domain: app.domain, name: app.name }))

  const setSeriesProvider =
    desired.seriesProvider === current.seriesProvider
      ? []
      : [{ _tag: 'SetSeriesProvider' as const, provider: desired.seriesProvider }]

  const setAppSeries = desired.apps
    .filter((app) => {
      const existing = currentApps.get(app.name)?.series ?? null

      return (
        existing?.from !== app.series?.from ||
        existing?.postalAddress !== app.series?.postalAddress
      )
    })
    .map((app) => ({
      _tag: 'SetAppSeries' as const,
      name: app.name,
      series: app.series === null ? null : { ...app.series }
    }))

  const setAppSenders = desired.apps
    .filter(
      (app) => !sameList(app.senders, currentApps.get(app.name)?.senders ?? [])
    )
    .map((app) => ({
      _tag: 'SetAppSenders' as const,
      name: app.name,
      senders: [...app.senders]
    }))

  // A removed person who views an app shows up here: the desired viewers
  // only name people in the config.
  const setAppViewers = desired.apps
    .filter(
      (app) => !sameList(app.viewers, currentApps.get(app.name)?.viewers ?? [])
    )
    .map((app) => ({
      _tag: 'SetAppViewers' as const,
      name: app.name,
      viewers: [...app.viewers]
    }))

  const removeApps = current.apps
    .filter((app) => !desiredApps.has(app.name))
    .map((app) => ({ _tag: 'RemoveApp' as const, name: app.name }))

  // Archived mailboxes of a removed domain are kept by design; only the
  // domain row is deleted.
  const removeDomains = current.domains
    .filter((domain) => !desiredDomains.has(domain))
    .map((domain) => ({ _tag: 'RemoveDomain' as const, domain }))

  return [
    ...sorted(addDomains, (change) => change.domain),
    ...sorted(addPeople, (change) => change.email),
    ...sorted(renamePeople, (change) => change.email),
    ...sorted(addMailboxes, (change) => change.address),
    ...sorted(restoreMailboxes, (change) => change.address),
    ...sorted(addApps, (change) => change.name),
    ...setSeriesProvider,
    ...sorted(setAppSeries, (change) => change.name),
    ...sorted(setAppSenders, (change) => change.name),
    ...sorted(setAppViewers, (change) => change.name),
    ...sorted(grantAccess, (change) => `${change.mailbox}\n${change.person}`),
    ...sorted(revokeAccess, (change) => `${change.mailbox}\n${change.person}`),
    ...sorted(archiveMailboxes, (change) => change.address),
    ...sorted(removeApps, (change) => change.name),
    ...sorted(removePeople, (change) => change.email),
    ...sorted(removeDomains, (change) => change.domain)
  ]
}
