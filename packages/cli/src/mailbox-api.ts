import { AdminState, CurrentState } from '@couriercrow/core'
import type { Change, EmailAddress } from '@couriercrow/core'
import { Context, Effect, Layer, Option, Schema } from 'effect'
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse
} from 'effect/http'
import type { HttpClientError } from 'effect/http'

import { printable } from './printable'
import { credentialsPath } from './product'

// For deploy credentials a run cannot use or make: CI has them from its
// secrets, and only a deploy from a terminal makes new ones.
export const ciCredentialsMessage =
  'Deploy credentials are missing or no longer valid. Run bunx couriercrow deploy once from a terminal, then copy the values with bunx couriercrow credentials show into your CI secrets.'

export class MailboxApiError extends Schema.TaggedError<MailboxApiError>()(
  'MailboxApiError',
  { message: Schema.String }
) {}

// The state as GET /api/admin/state gives it, with what the plan needs about
// series history. The extras are absent from older apps.
export const DeployedState = Schema.Struct({
  ...CurrentState.fields,
  hasEnrollments: Schema.optional(Schema.Boolean),
  unsubscribePageNeededUntil: Schema.optional(Schema.NullOr(Schema.String))
})
export type DeployedState = typeof DeployedState.Type

interface MailboxApiShape {
  applyChanges: (
    changes: readonly Change[]
  ) => Effect.Effect<void, MailboxApiError>
  // none when the app is not deployed yet.
  currentState: () => Effect.Effect<Option.Option<DeployedState>, MailboxApiError>
  // Whether the Worker has RESEND_API_KEY. The API never tells the value.
  // none when the app is not deployed yet.
  hasSeriesProviderKey: () => Effect.Effect<Option.Option<boolean>, MailboxApiError>
  // Deletes part of the mail per call. isFinished is false while there is
  // more: call it again.
  purgeMailbox: (
    address: EmailAddress
  ) => Effect.Effect<
    { deletedMessages: number; isFinished: boolean },
    MailboxApiError
  >
  // none when the app is not deployed yet.
  version: () => Effect.Effect<Option.Option<string>, MailboxApiError>
}

// The admin endpoints of the API Worker.
export class MailboxApi extends Context.Service<MailboxApi, MailboxApiShape>()(
  'MailboxApi'
) {}

// ---------------------------------------------------------------------------
// Fake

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

// ---------------------------------------------------------------------------
// Live

const timeout = '30 seconds'

const errorBody = Schema.Struct({ message: Schema.String })
const versionBody = Schema.Struct({ version: Schema.String })
const purgeBody = Schema.Struct({
  deletedMessages: Schema.Number,
  isFinished: Schema.Boolean
})

export interface AccessCredentials {
  clientId: string
  clientSecret: string
}

export interface MailboxApiSettings {
  // Without credentials every read answers "not deployed" and writes fail.
  credentials:
    | Option.Option<AccessCredentials>
    | (() => Option.Option<AccessCredentials>)
  // The credentials come from COURIER_CROW_DEPLOY_CLIENT_ID and _SECRET, so
  // deleting the file would not help when the app rejects them.
  credentialsFromEnvironment?: boolean
  hostname: string
}

const decodeErrorBody = Schema.decodeUnknownOption(errorBody)

function isJson(response: HttpClientResponse.HttpClientResponse): boolean {
  return (response.headers['content-type'] ?? '').includes('application/json')
}

function notAnswering(hostname: string, status: number): MailboxApiError {
  return new MailboxApiError({
    message: `The Courier Crow app at ${hostname} is not answering correctly (status ${status}). Try again in a minute.`
  })
}

// Reads one response from the admin API. Our own JSON { message } errors pass
// through. A redirect, 401 or 403 that is not our JSON is the Access login:
// the credentials are wrong or expired. Any other answer that is not our JSON
// means the app is failing. None of these mean "not deployed".
export function readMailboxApiResponse<Value extends Schema.Constraint>(
  schema: Value,
  hostname: string,
  credentialsFromEnvironment = false
): (
  response: HttpClientResponse.HttpClientResponse
) => Effect.Effect<Value['Type'], MailboxApiError, Value['DecodingServices']> {
  const success = (body: unknown) =>
    Schema.decodeUnknownEffect(schema)(body).pipe(
      Effect.mapError(
        () =>
          new MailboxApiError({
            message:
              'The Courier Crow app answered in a format this CLI does not understand. Run deploy to update the app.'
          })
      )
    )

  return Effect.fn('readMailboxApiResponse')(function* (response) {
    const ok = response.status >= 200 && response.status < 300

    if (!isJson(response)) {
      if (
        (response.status >= 300 && response.status < 400) ||
        response.status === 401 ||
        response.status === 403
      ) {
        return yield* new MailboxApiError({
          message: credentialsFromEnvironment
            ? ciCredentialsMessage
            : `The Courier Crow app at ${hostname} rejected the deploy credentials. Delete ${credentialsPath} and run deploy again to create new ones.`
        })
      }

      if (ok) {
        const text = yield* response.text.pipe(
          Effect.catch(() => Effect.succeed('unreadable'))
        )

        if (text === '') {
          return yield* success(undefined)
        }
      }

      return yield* notAnswering(hostname, response.status)
    }

    const body: unknown = yield* response.json.pipe(
      Effect.mapError(() => notAnswering(hostname, response.status))
    )

    if (!ok) {
      const detail = decodeErrorBody(body)

      return yield* Option.isSome(detail) && response.status < 500
        ? new MailboxApiError({ message: printable(detail.value.message) })
        : notAnswering(hostname, response.status)
    }

    return yield* success(body)
  })
}

// The app counts as not deployed only when the hostname does not resolve or
// the connection is refused. Bun's fetch reports these as the cause code
// ENOTFOUND (Node style) and ConnectionRefused (Bun) on the transport error.
const notDeployedCodes = new Set(['ConnectionRefused', 'ECONNREFUSED', 'ENOTFOUND'])

export function isNotDeployed(error: HttpClientError.HttpClientError): boolean {
  const cause: unknown = error.reason._tag === 'TransportError' ? error.reason.cause : undefined
  const code =
    typeof cause === 'object' && cause !== null && 'code' in cause
      ? cause.code
      : undefined

  return typeof code === 'string' && notDeployedCodes.has(code)
}

function shortReason(error: HttpClientError.HttpClientError): string {
  const cause: unknown = error.reason._tag === 'TransportError' ? error.reason.cause : undefined

  return printable(
    cause instanceof Error && cause.message !== '' ? cause.message : error.message
  )
}

type Reply<Value> = { _tag: 'NotDeployed' } | { _tag: 'Reply'; value: Value }

export function MailboxApiLive(
  settings: MailboxApiSettings
): Layer.Layer<MailboxApi, never, HttpClient.HttpClient> {
  const { hostname } = settings

  // A function is read on every request: deploy creates the credentials
  // while it runs.
  const credentials = (): Option.Option<AccessCredentials> =>
    typeof settings.credentials === 'function'
      ? settings.credentials()
      : settings.credentials

  return Layer.effect(
    MailboxApi,
    Effect.gen(function* () {
      const client = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest((request) =>
          request.pipe(
            HttpClientRequest.prependUrl(`https://${hostname}`),
            HttpClientRequest.acceptJson,
            (withUrl) => {
              const current = credentials()

              return Option.isSome(current)
                ? HttpClientRequest.setHeaders(withUrl, {
                    'CF-Access-Client-Id': current.value.clientId,
                    'CF-Access-Client-Secret': current.value.clientSecret
                  })
                : withUrl
            }
          )
        )
      )

      // Runs a request without following redirects: a redirect is the Access
      // login page, which must not be mistaken for an answer.
      const send = <Value extends Schema.Constraint>(
        request: HttpClientRequest.HttpClientRequest,
        schema: Value
      ): Effect.Effect<
        Reply<Value['Type']>,
        MailboxApiError,
        Value['DecodingServices']
      > =>
        client.execute(request).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, {
            redirect: 'manual'
          }),
          Effect.matchEffect({
            onFailure: (error) =>
              isNotDeployed(error)
                ? Effect.succeed({ _tag: 'NotDeployed' as const })
                : Effect.fail(
                    new MailboxApiError({
                      message: `Could not reach the Courier Crow app at ${hostname}: ${shortReason(error)}. Check your connection and try again.`
                    })
                  ),
            onSuccess: (response) =>
              readMailboxApiResponse(
                schema,
                hostname,
                settings.credentialsFromEnvironment === true
              )(response).pipe(
                Effect.map((value) => ({ _tag: 'Reply' as const, value }))
              )
          }),
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () =>
              Effect.fail(
                new MailboxApiError({
                  message: `Could not reach the Courier Crow app at ${hostname}: no answer within 30 seconds. Check your connection and try again.`
                })
              )
          })
        )

      // For writes, "not deployed" is a failure.
      const write = <Value extends Schema.Constraint>(
        request: HttpClientRequest.HttpClientRequest,
        schema: Value
      ) =>
        Effect.gen(function* () {
          if (Option.isNone(credentials())) {
            return yield* new MailboxApiError({
              message: `No Access service token found in ${credentialsPath}. Run deploy to create one.`
            })
          }

          const reply = yield* send(request, schema)

          if (reply._tag === 'NotDeployed') {
            return yield* new MailboxApiError({
              message: `The Courier Crow app is not reachable at ${hostname}. Run deploy first.`
            })
          }

          return reply.value
        })

      const read = <Value extends Schema.Constraint>(
        request: HttpClientRequest.HttpClientRequest,
        schema: Value
      ): Effect.Effect<
        Option.Option<Value['Type']>,
        MailboxApiError,
        Value['DecodingServices']
      > =>
        Option.isNone(credentials())
          ? Effect.succeed(Option.none())
          : send(request, schema).pipe(
              Effect.map((reply) =>
                reply._tag === 'Reply'
                  ? Option.some(reply.value)
                  : Option.none()
              )
            )

      return MailboxApi.of({
        applyChanges: (changes) =>
          write(
            HttpClientRequest.post('/api/admin/changes').pipe(
              HttpClientRequest.bodyJsonUnsafe({ changes })
            ),
            Schema.Undefined
          ).pipe(Effect.asVoid),

        currentState: () =>
          read(HttpClientRequest.get('/api/admin/state'), DeployedState),

        hasSeriesProviderKey: () =>
          read(
            HttpClientRequest.get('/api/admin/state'),
            Schema.Struct({ hasSeriesProviderKey: AdminState.fields.hasSeriesProviderKey })
          ).pipe(
            Effect.map(Option.map((state) => state.hasSeriesProviderKey))
          ),

        purgeMailbox: (address) =>
          write(
            HttpClientRequest.delete(
              `/api/admin/mailboxes/${encodeURIComponent(address)}`
            ),
            purgeBody
          ),

        version: () =>
          read(HttpClientRequest.get('/api/admin/version'), versionBody).pipe(
            Effect.map(Option.map((body) => body.version))
          )
      })
    })
  )
}
