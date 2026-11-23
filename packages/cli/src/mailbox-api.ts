import { CurrentState } from '@mailbox/core'
import type { Change, EmailAddress } from '@mailbox/core'
import { Context, Effect, Layer, Option, Schema } from 'effect'
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse
} from 'effect/http'

export class MailboxApiError extends Schema.TaggedError<MailboxApiError>()(
  'MailboxApiError',
  { message: Schema.String }
) {}

interface MailboxApiShape {
  applyChanges: (
    changes: readonly Change[]
  ) => Effect.Effect<void, MailboxApiError>
  // none when the app is not deployed yet.
  currentState: () => Effect.Effect<Option.Option<CurrentState>, MailboxApiError>
  purgeMailbox: (
    address: EmailAddress
  ) => Effect.Effect<{ deletedMessages: number }, MailboxApiError>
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
  // none: the app is not deployed.
  state?: Option.Option<CurrentState>
  version?: Option.Option<string>
}

export interface MailboxApiFakeCalls {
  appliedChanges: Change[][]
  purged: EmailAddress[]
}

export function MailboxApiFake(
  options: MailboxApiFakeOptions = {},
  calls: MailboxApiFakeCalls = { appliedChanges: [], purged: [] }
): Layer.Layer<MailboxApi> {
  return Layer.succeed(
    MailboxApi,
    MailboxApi.of({
      applyChanges: (changes) =>
        Effect.sync(() => {
          calls.appliedChanges.push([...changes])
        }),
      currentState: () => Effect.succeed(options.state ?? Option.none()),
      purgeMailbox: (address) =>
        Effect.sync(() => {
          calls.purged.push(address)

          return { deletedMessages: 0 }
        }),
      version: () => Effect.succeed(options.version ?? Option.none())
    })
  )
}

// ---------------------------------------------------------------------------
// Live

const timeout = '30 seconds'

const errorBody = Schema.Struct({ message: Schema.String })
const versionBody = Schema.Struct({ version: Schema.String })
const purgeBody = Schema.Struct({ deletedMessages: Schema.Number })

export interface AccessCredentials {
  clientId: string
  clientSecret: string
}

export interface MailboxApiSettings {
  // Without credentials every read answers "not deployed" and writes fail.
  credentials: Option.Option<AccessCredentials>
  hostname: string
}

type Reply<Value> =
  | { _tag: 'NotDeployed' }
  | { _tag: 'Reply'; value: Value }

const decodeErrorBody = Schema.decodeUnknownOption(errorBody)

// Reads one response from the admin API. A response that is not JSON, such as
// a Cloudflare error page, is not from our API, so the app is not deployed.
export function readMailboxApiResponse<Value extends Schema.Constraint>(
  schema: Value
): (
  response: HttpClientResponse.HttpClientResponse
) => Effect.Effect<
  Reply<Value['Type']>,
  MailboxApiError,
  Value['DecodingServices']
> {
  return Effect.fn('readMailboxApiResponse')(function* (response) {
    const contentType = response.headers['content-type'] ?? ''

    if (!contentType.includes('application/json')) {
      if (response.status >= 200 && response.status < 300) {
        // An empty success, such as 204 on applyChanges.
        const text = yield* response.text.pipe(
          Effect.catch(() => Effect.succeed('not empty'))
        )

        if (text === '') {
          return { _tag: 'Reply' as const, value: undefined }
        }
      }

      return { _tag: 'NotDeployed' as const }
    }

    const body: unknown = yield* response.json.pipe(
      Effect.mapError(
        () =>
          new MailboxApiError({
            message:
              'The mailbox app answered with a body that is not valid JSON. Run deploy again.'
          })
      )
    )

    if (response.status < 200 || response.status >= 300) {
      const detail = decodeErrorBody(body)

      return yield* new MailboxApiError({
        message: Option.isSome(detail)
          ? detail.value.message
          : `The mailbox app answered with HTTP ${response.status}. Try again.`
      })
    }

    const value = yield* Schema.decodeUnknownEffect(schema)(body).pipe(
      Effect.mapError(
        () =>
          new MailboxApiError({
            message:
              'The mailbox app answered in a format this CLI does not understand. Run deploy to update the app.'
          })
      )
    )

    return { _tag: 'Reply' as const, value }
  })
}

export function MailboxApiLive(
  settings: MailboxApiSettings
): Layer.Layer<MailboxApi, never, HttpClient.HttpClient> {
  return Layer.effect(
    MailboxApi,
    Effect.gen(function* () {
      const client = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest((request) =>
          request.pipe(
            HttpClientRequest.prependUrl(`https://${settings.hostname}`),
            HttpClientRequest.acceptJson,
            (withUrl) =>
              Option.isSome(settings.credentials)
                ? HttpClientRequest.setHeaders(withUrl, {
                    'CF-Access-Client-Id': settings.credentials.value.clientId,
                    'CF-Access-Client-Secret':
                      settings.credentials.value.clientSecret
                  })
                : withUrl
          )
        )
      )

      // Runs a request. A hostname that does not resolve, a refused
      // connection or a timeout while connecting means nothing is deployed.
      const send = <Value extends Schema.Constraint>(
        request: HttpClientRequest.HttpClientRequest,
        schema: Value
      ): Effect.Effect<
        Reply<Value['Type']>,
        MailboxApiError,
        Value['DecodingServices']
      > =>
        client.execute(request).pipe(
          Effect.matchEffect({
            onFailure: (error) =>
              error.reason._tag === 'TransportError'
                ? Effect.succeed({ _tag: 'NotDeployed' as const })
                : Effect.fail(
                    new MailboxApiError({
                      message: `The request to ${settings.hostname} failed: ${error.message}. Try again.`
                    })
                  ),
            onSuccess: readMailboxApiResponse(schema)
          }),
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () =>
              Effect.fail(
                new MailboxApiError({
                  message: `${settings.hostname} did not answer within 30 seconds. Try again in a moment.`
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
          if (Option.isNone(settings.credentials)) {
            return yield* new MailboxApiError({
              message:
                'No Access service token found in .mailbox/credentials.json. Run deploy to create one.'
            })
          }

          const reply = yield* send(request, schema)

          if (reply._tag === 'NotDeployed') {
            return yield* new MailboxApiError({
              message: `The mailbox app is not reachable at ${settings.hostname}. Run deploy first.`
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
        Option.isNone(settings.credentials)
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
          read(HttpClientRequest.get('/api/admin/state'), CurrentState),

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
