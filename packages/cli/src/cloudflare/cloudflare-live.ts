import { Effect, Layer, Schema } from 'effect'
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse
} from 'effect/http'

import { printable } from '../printable'
import { Cloudflare, CloudflareError } from './cloudflare-client'
import { accessMethods } from './cloudflare-live-access'
import { accountMethods } from './cloudflare-live-account'
import { paidPlanMessage } from './cloudflare-live-api'
import { checkMethods } from './cloudflare-live-checks'
import { queueMethods } from './cloudflare-live-queues'
import type {
  CloudflarePage,
  Interpret,
  LiveApi
} from './cloudflare-live-api'
import { isCloudflareMxHost, zoneMethods } from './cloudflare-live-zone'

export { isCloudflareMxHost, paidPlanMessage }
export type { CloudflarePage }

const apiUrl = 'https://api.cloudflare.com/client/v4'
const pageSize = 50
// Stops a paging loop that never ends.
const maxPages = 100
const timeout = '30 seconds'

// Cloudflare error codes that mean the token itself is not accepted.
const invalidTokenCodes = new Set([6003, 6111, 9106, 9109])

const envelope = Schema.Struct({
  result: Schema.Unknown,
  result_info: Schema.optional(
    Schema.Struct({ total_pages: Schema.optional(Schema.Number) })
  )
})

const errorEnvelope = Schema.Struct({
  errors: Schema.optional(
    Schema.Array(
      Schema.Struct({
        code: Schema.optional(Schema.Number),
        message: Schema.optional(Schema.String)
      })
    )
  )
})

const decodeErrorEnvelope = Schema.decodeUnknownOption(errorEnvelope)

export const unauthorizedMessage =
  'Cloudflare rejected the API token. Check CLOUDFLARE_API_TOKEN, or create a new token under My Profile > API Tokens.'

// Turns one Cloudflare response into the decoded result, or a CloudflareError.
// The plan turns forbidden into a message that names the missing permission.
// A call can pass `interpret` to read an error its own way.
export function readCloudflareResponse<Value extends Schema.Constraint>(
  schema: Value,
  interpret?: Interpret
): (
  response: HttpClientResponse.HttpClientResponse
) => Effect.Effect<
  CloudflarePage<Value['Type']>,
  CloudflareError,
  Value['DecodingServices']
> {
  return Effect.fn('readCloudflareResponse')(function* (response) {
    const body: unknown = yield* response.json.pipe(
      Effect.catch(() => Effect.succeed(undefined))
    )
    const detail = decodeErrorEnvelope(body)
    const errors = detail._tag === 'Some' ? (detail.value.errors ?? []) : []
    const failed = response.status < 200 || response.status >= 300

    // A 403 is always a missing permission, whatever its error code says.
    if (
      response.status === 401 ||
      (response.status !== 403 &&
        errors.some((error) => invalidTokenCodes.has(error.code ?? 0)))
    ) {
      return yield* new CloudflareError({
        kind: 'unauthorized',
        message: unauthorizedMessage
      })
    }

    const interpreted = failed
      ? interpret?.(
          response.status,
          errors.flatMap((error) =>
            error.message === undefined ? [] : [error.message]
          )
        )
      : undefined

    if (interpreted !== undefined) {
      return yield* interpreted
    }

    if (response.status === 403) {
      return yield* new CloudflareError({
        kind: 'forbidden',
        message:
          'Cloudflare refused the request (HTTP 403). The API token is missing a permission.'
      })
    }

    if (response.status === 404) {
      return yield* new CloudflareError({
        kind: 'notFound',
        message: 'Cloudflare could not find what was asked for (HTTP 404).'
      })
    }

    if (failed) {
      const first = errors[0]?.message

      return yield* new CloudflareError({
        kind: 'other',
        message: `Cloudflare answered with HTTP ${response.status}${
          first === undefined ? '' : `: ${printable(first)}`
        }. Try again in a moment.`
      })
    }

    const notUnderstood = () =>
      new CloudflareError({
        kind: 'other',
        message:
          'Cloudflare answered in a format Courier Crow does not understand. Update the Courier Crow CLI and try again.'
      })

    const outer = yield* Schema.decodeUnknownEffect(envelope)(body).pipe(
      Effect.mapError(notUnderstood)
    )
    const result = yield* Schema.decodeUnknownEffect(schema)(
      outer.result
    ).pipe(Effect.mapError(notUnderstood))

    return {
      result,
      totalPages: outer.result_info?.total_pages ?? 1
    }
  })
}

export interface CloudflareSettings {
  accountId: string
  // The hostname of the Courier Crow app, which is the domain of its Access
  // application.
  hostname: string
  token: string
}

export function CloudflareLive(
  settings: CloudflareSettings
): Layer.Layer<Cloudflare, never, HttpClient.HttpClient> {
  return Layer.effect(
    Cloudflare,
    Effect.gen(function* () {
      const client = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest((request) =>
          request.pipe(
            HttpClientRequest.prependUrl(apiUrl),
            HttpClientRequest.bearerToken(settings.token),
            HttpClientRequest.acceptJson
          )
        )
      )

      // One request with a 30 second timeout and the response decoded.
      const execute = <Value extends Schema.Constraint>(
        request: HttpClientRequest.HttpClientRequest,
        schema: Value,
        interpret?: Interpret
      ): Effect.Effect<
        CloudflarePage<Value['Type']>,
        CloudflareError,
        Value['DecodingServices']
      > =>
        client.execute(request).pipe(
          Effect.mapError(
            (error) =>
              new CloudflareError({
                kind: 'other',
                message: `Could not reach Cloudflare: ${printable(error.message)}. Check your network connection and try again.`
              })
          ),
          Effect.flatMap(readCloudflareResponse(schema, interpret)),
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () =>
              Effect.fail(
                new CloudflareError({
                  kind: 'other',
                  message:
                    'Cloudflare did not answer within 30 seconds. Try again in a moment.'
                })
              )
          })
        )

      const get: LiveApi['get'] = (path, schema, urlParams = {}) =>
        execute(HttpClientRequest.get(path, { urlParams }), schema)

      const getAll: LiveApi['getAll'] = (path, item, what, urlParams = {}) =>
        Effect.gen(function* () {
          const items: (typeof item)['Type'][] = []
          let page = 1
          let totalPages = 1

          while (page <= totalPages) {
            if (page > maxPages) {
              return yield* new CloudflareError({
                kind: 'other',
                message: `Cloudflare returned more pages than expected for ${what}. This is a bug in Courier Crow; please report it.`
              })
            }

            const response = yield* get(path, Schema.Array(item), {
              ...urlParams,
              page: String(page),
              per_page: String(pageSize)
            })

            items.push(...response.result)
            totalPages = response.totalPages
            page += 1
          }

          return items
        })

      // A write with a JSON body. The result is decoded with the schema.
      const write: LiveApi['write'] = (method, path, body, schema, interpret) =>
        execute(
          (method === 'POST'
            ? HttpClientRequest.post(path)
            : HttpClientRequest.put(path)
          ).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
          schema,
          interpret
        ).pipe(Effect.map((page) => page.result))

      const remove: LiveApi['remove'] = (path) =>
        execute(HttpClientRequest.delete(path), Schema.Unknown).pipe(
          Effect.asVoid
        )

      const api: LiveApi = {
        account: `/accounts/${encodeURIComponent(settings.accountId)}`,
        accountId: settings.accountId,
        get,
        getAll,
        hostname: settings.hostname,
        remove,
        write
      }

      return Cloudflare.of({
        ...accessMethods(api),
        ...accountMethods(api),
        ...checkMethods(api),
        ...queueMethods(api),
        ...zoneMethods(api)
      })
    })
  )
}
