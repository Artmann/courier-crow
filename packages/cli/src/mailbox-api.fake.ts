// A stateful fake of the app's admin API, for tests. Not shipped: the
// package's files leave out *.fake.ts.
import type { Change, CurrentState, EmailAddress } from '@couriercrow/core'
import { Effect, Layer, Option } from 'effect'

import { MailboxApi, MailboxApiError } from './mailbox-api'
import type { DeployedState } from './mailbox-api'

export interface MailboxApiFakeOptions {
  // Fails applyChanges, or purgeMailbox.
  applyFailure?: MailboxApiError
  // Fails only the nth applyChanges call, counted from 1 over the life of the
  // fake.
  applyFailureOnCall?: { call: number; error: MailboxApiError }
  // Applies the nth applyChanges call, then fails it, as when the answer is
  // lost on the way back. Counted like applyFailureOnCall.
  answerLostOnCall?: { call: number; error: MailboxApiError }
  // Fails only the nth currentState call, counted from 1.
  currentStateFailureOnCall?: { call: number; error: MailboxApiError }
  // How many messages a purge reports, in one call.
  deletedMessages?: number
  purgeFailure?: MailboxApiError
  // How many messages each purge call reports; the last call finishes the
  // purge. Wins over deletedMessages.
  purgeRounds?: readonly number[]
  // Whether the Worker has RESEND_API_KEY. False when not given.
  seriesProviderKey?: boolean
  // When it answers false, currentState says none: the app does not accept
  // the credentials yet.
  visible?: () => boolean
  // none: the app is not deployed. Applied changes are added to it.
  state?: Option.Option<DeployedState>
  // A function lets a test change the answer while it runs, for example when
  // the app gets deployed.
  version?: Option.Option<string> | (() => Option.Option<string>)
  // Fails every version call.
  versionFailure?: MailboxApiError
}

export interface MailboxApiFakeCalls {
  appliedChanges: Change[][]
  // Every call in order, for tests that also record other services.
  log?: string[]
  purged: EmailAddress[]
}

function sorted<Item extends string>(items: readonly Item[]): Item[] {
  return [...items].sort()
}

// What the real API does with one change, for the fake's state.
function applyChange(state: CurrentState, change: Change): CurrentState {
  const updateApp = (
    name: string,
    update: (app: CurrentState['apps'][number]) => CurrentState['apps'][number]
  ): CurrentState => ({
    ...state,
    apps: state.apps.map((app) => (app.name === name ? update(app) : app))
  })

  switch (change._tag) {
    // An upsert: an app that is there already moves to the domain and keeps
    // its client id, senders and viewers.
    case 'AddApp':
      return state.apps.some((app) => app.name === change.name)
        ? updateApp(change.name, (app) => ({ ...app, domain: change.domain }))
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
            ].sort((left, right) => (left.name < right.name ? -1 : 1))
          }
    case 'AddDomain':
      return state.domains.includes(change.domain)
        ? state
        : { ...state, domains: sorted([...state.domains, change.domain]) }
    case 'AddMailbox':
      return state.mailboxes.some((mailbox) => mailbox.address === change.address)
        ? state
        : {
            ...state,
            mailboxes: [
              ...state.mailboxes,
              {
                address: change.address,
                domain: change.domain,
                people: [],
                state: 'active' as const
              }
            ]
          }
    // An upsert: a person who is there already gets the new name.
    case 'AddPerson':
      return state.people.some((person) => person.email === change.email)
        ? {
            ...state,
            people: state.people.map((person) =>
              person.email === change.email
                ? { ...person, name: change.name }
                : person
            )
          }
        : {
            ...state,
            people: [...state.people, { email: change.email, name: change.name }]
          }
    // Only an active mailbox, like the API.
    case 'ArchiveMailbox':
      return {
        ...state,
        mailboxes: state.mailboxes.map((mailbox) =>
          mailbox.address === change.address && mailbox.state === 'active'
            ? { ...mailbox, state: 'archived' as const }
            : mailbox
        )
      }
    case 'GrantAccess':
      return {
        ...state,
        mailboxes: state.mailboxes.map((mailbox) =>
          mailbox.address === change.mailbox &&
          !mailbox.people.includes(change.person)
            ? { ...mailbox, people: sorted([...mailbox.people, change.person]) }
            : mailbox
        )
      }
    // The app's log stays in the database; the fake does not keep one.
    case 'RemoveApp':
      return {
        ...state,
        apps: state.apps.filter((app) => app.name !== change.name)
      }
    // Only the domain row goes. Its mailboxes are archived by their own
    // ArchiveMailbox changes.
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
        mailboxes: state.mailboxes.map((mailbox) => ({
          ...mailbox,
          people: mailbox.people.filter((person) => person !== change.email)
        })),
        people: state.people.filter((person) => person.email !== change.email)
      }
    case 'RenamePerson':
      return {
        ...state,
        people: state.people.map((person) =>
          person.email === change.email
            ? { ...person, name: change.name }
            : person
        )
      }
    // Only an archived mailbox, like the API.
    case 'RestoreMailbox':
      return {
        ...state,
        mailboxes: state.mailboxes.map((mailbox) =>
          mailbox.address === change.address && mailbox.state === 'archived'
            ? { ...mailbox, state: 'active' as const }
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
                people: mailbox.people.filter(
                  (person) => person !== change.person
                )
              }
            : mailbox
        )
      }
    case 'SetAppClient':
      return updateApp(change.name, (app) => ({
        ...app,
        clientId: change.clientId
      }))
    case 'SetAppSenders':
      return updateApp(change.name, (app) => ({
        ...app,
        senders: sorted([...new Set(change.senders)])
      }))
    // An app that is not there is left alone, like the API's update.
    case 'SetAppSeries':
      return updateApp(change.name, (app) => ({ ...app, series: change.series }))
    case 'SetAppViewers':
      return updateApp(change.name, (app) => ({
        ...app,
        viewers: sorted([...new Set(change.viewers)])
      }))
    case 'SetSeriesProvider':
      return { ...state, seriesProvider: change.provider }
  }
}

export function MailboxApiFake(
  options: MailboxApiFakeOptions = {},
  calls: MailboxApiFakeCalls = { appliedChanges: [], purged: [] }
): Layer.Layer<MailboxApi> {
  let state = options.state ?? Option.none<DeployedState>()
  let applyCalls = 0
  let stateCalls = 0
  const purgeRounds = [...(options.purgeRounds ?? [options.deletedMessages ?? 0])]

  const log = (entry: string) => {
    calls.log?.push(entry)
  }

  return Layer.succeed(
    MailboxApi,
    MailboxApi.of({
      applyChanges: (changes) =>
        Effect.suspend(() => {
          log(`applyChanges ${changes.length}`)
          applyCalls += 1

          if (options.applyFailure !== undefined) {
            return Effect.fail(options.applyFailure)
          }

          if (options.applyFailureOnCall?.call === applyCalls) {
            return Effect.fail(options.applyFailureOnCall.error)
          }

          // One change after another, as the API applies them without a
          // transaction. A client id that another app has fails like the
          // API's unique column: the changes before it stay applied.
          const applied = Effect.suspend(() => {
            calls.appliedChanges.push([...changes])

            let next = Option.getOrElse(
              state,
              (): CurrentState => ({
                apps: [],
                domains: [],
                mailboxes: [],
                people: [],
                seriesProvider: null
              })
            )

            for (const change of changes) {
              if (
                change._tag === 'SetAppClient' &&
                next.apps.some(
                  (app) =>
                    app.clientId === change.clientId && app.name !== change.name
                )
              ) {
                state = Option.some(next)

                return Effect.fail(
                  new MailboxApiError({
                    message: 'Something went wrong on our side. Try again in a moment.'
                  })
                )
              }

              next = applyChange(next, change)
            }

            state = Option.some(next)

            return Effect.void
          })

          return options.answerLostOnCall?.call === applyCalls
            ? applied.pipe(Effect.andThen(Effect.fail(options.answerLostOnCall.error)))
            : applied
        }),
      currentState: () =>
        Effect.suspend(() => {
          log('currentState')
          stateCalls += 1

          if (options.currentStateFailureOnCall?.call === stateCalls) {
            return Effect.fail(options.currentStateFailureOnCall.error)
          }

          return Effect.succeed(
            options.visible?.() === false ? Option.none<DeployedState>() : state
          )
        }),
      hasSeriesProviderKey: () =>
        Effect.sync(() => {
          log('hasSeriesProviderKey')

          return options.visible?.() === false
            ? Option.none<boolean>()
            : Option.map(state, () => options.seriesProviderKey ?? false)
        }),
      purgeMailbox: (address) =>
        Effect.suspend(() => {
          log(`purgeMailbox ${address}`)

          if (options.purgeFailure !== undefined) {
            return Effect.fail(options.purgeFailure)
          }

          return Effect.sync(() => {
            calls.purged.push(address)

            const deletedMessages = purgeRounds.shift() ?? 0

            return { deletedMessages, isFinished: purgeRounds.length === 0 }
          })
        }),
      version: () =>
        Effect.suspend(() => {
          log('version')

          if (options.versionFailure !== undefined) {
            return Effect.fail(options.versionFailure)
          }

          const version = options.version

          return Effect.succeed(
            typeof version === 'function' ? version() : (version ?? Option.none())
          )
        })
    })
  )
}
