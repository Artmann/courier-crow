import { EmailAddress } from '@mailbox/core'
import type { DomainName } from '@mailbox/core'
import { Effect, Layer, Schema } from 'effect'
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse
} from 'effect/http'

import { Cloudflare, CloudflareError, workerName } from './cloudflare-client'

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

export interface CloudflarePage<Value> {
  result: Value
  totalPages: number
}

export const unauthorizedMessage =
  'Cloudflare rejected the API token. Check CLOUDFLARE_API_TOKEN, or create a new token under My Profile > API Tokens.'

// Turns one Cloudflare response into the decoded result, or a CloudflareError.
// The plan turns forbidden into a message that names the missing permission.
export function readCloudflareResponse<Value extends Schema.Constraint>(
  schema: Value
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

    if (
      response.status === 401 ||
      errors.some((error) => invalidTokenCodes.has(error.code ?? 0))
    ) {
      return yield* new CloudflareError({
        kind: 'unauthorized',
        message: unauthorizedMessage
      })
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

    if (response.status < 200 || response.status >= 300) {
      const first = errors[0]?.message

      return yield* new CloudflareError({
        kind: 'other',
        message: `Cloudflare answered with HTTP ${response.status}${
          first === undefined ? '' : `: ${first}`
        }. Try again in a moment.`
      })
    }

    const notUnderstood = () =>
      new CloudflareError({
        kind: 'other',
        message:
          'Cloudflare answered in a format Mailbox does not understand. Update the mailbox CLI and try again.'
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
  // The hostname of the mailbox app, which is the domain of its Access
  // application.
  hostname: string
  token: string
}

const zoneItem = Schema.Struct({ id: Schema.String })
const routingSettings = Schema.Struct({ enabled: Schema.Boolean })
const dnsRecord = Schema.Struct({
  content: Schema.String,
  name: Schema.String,
  type: Schema.String
})
const routingRule = Schema.Struct({})
const catchAllRule = Schema.Struct({
  actions: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      value: Schema.optional(Schema.Array(Schema.String))
    })
  ),
  enabled: Schema.Boolean
})
const sendingSubdomain = Schema.Struct({
  enabled: Schema.Boolean,
  name: Schema.String
})
const accessApplication = Schema.Struct({
  domain: Schema.optional(Schema.String),
  id: Schema.String
})
const accessPolicy = Schema.Struct({
  decision: Schema.String,
  include: Schema.optional(
    Schema.Array(
      Schema.Struct({
        email: Schema.optional(Schema.Struct({ email: Schema.String }))
      })
    )
  )
})

const decodeEmailAddress = Schema.decodeUnknownOption(EmailAddress)

export function isCloudflareMxHost(host: string): boolean {
  return /(^|\.)mx\.cloudflare\.net\.?$/i.test(host)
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

      // One GET with a 30 second timeout and the response decoded.
      const get = <Value extends Schema.Constraint>(
        path: string,
        schema: Value,
        urlParams: Record<string, string> = {}
      ): Effect.Effect<
        CloudflarePage<Value['Type']>,
        CloudflareError,
        Value['DecodingServices']
      > =>
        client.get(path, { urlParams }).pipe(
          Effect.mapError(
            (error) =>
              new CloudflareError({
                kind: 'other',
                message: `Could not reach Cloudflare: ${error.message}. Check your network connection and try again.`
              })
          ),
          Effect.flatMap(readCloudflareResponse(schema)),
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

      // A list endpoint, read page by page.
      const getAll = <Item extends Schema.Constraint>(
        path: string,
        item: Item,
        urlParams: Record<string, string> = {}
      ) =>
        Effect.gen(function* () {
          const items: Item['Type'][] = []
          let page = 1
          let totalPages = 1

          while (page <= totalPages && page <= maxPages) {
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

      // Email Routing answers 404 for a zone that never enabled it. That
      // means "not enabled", not a failure.
      const orWhenNotFound = <Value, Failure, Requirements>(
        fallback: Value,
        effect: Effect.Effect<Value, Failure | CloudflareError, Requirements>
      ) =>
        effect.pipe(
          Effect.catch((error: Failure | CloudflareError) =>
            error instanceof CloudflareError && error.kind === 'notFound'
              ? Effect.succeed(fallback)
              : Effect.fail(error)
          )
        )

      // GET /zones?name=<domain>&account.id=<account>
      const zoneId = (domain: DomainName) =>
        get('/zones', Schema.Array(zoneItem), {
          'account.id': settings.accountId,
          name: domain,
          per_page: '1'
        }).pipe(Effect.map((page) => page.result[0]?.id ?? null))

      // GET /zones/:zone/email/routing
      const routingEnabled = (zone: string) =>
        orWhenNotFound(
          false,
          get(`/zones/${zone}/email/routing`, routingSettings).pipe(
            Effect.map((page) => page.result.enabled)
          )
        )

      // GET /zones/:zone/dns_records?type=MX. Only records at the apex count.
      const foreignMxHosts = (zone: string, domain: DomainName) =>
        getAll(`/zones/${zone}/dns_records`, dnsRecord, { type: 'MX' }).pipe(
          Effect.map((records) =>
            records
              .filter(
                (record) => record.type === 'MX' && record.name === domain
              )
              .map((record) => record.content)
              .filter((host) => !isCloudflareMxHost(host))
          )
        )

      // GET /zones/:zone/email/routing/rules (does not list the catch-all)
      const foreignRoutingRuleCount = (zone: string) =>
        orWhenNotFound(
          0,
          getAll(`/zones/${zone}/email/routing/rules`, routingRule).pipe(
            Effect.map((rules) => rules.length)
          )
        )

      // GET /zones/:zone/email/routing/rules/catch_all
      const catchAllPointsToWorker = (zone: string) =>
        orWhenNotFound(
          false,
          get(`/zones/${zone}/email/routing/rules/catch_all`, catchAllRule).pipe(
            Effect.map(
              (page) =>
                page.result.enabled &&
                page.result.actions.some(
                  (action) =>
                    action.type === 'worker' &&
                    action.value?.[0] === workerName
                )
            )
          )
        )

      // GET /zones/:zone/email/sending/subdomains
      const sendingOnboarded = (zone: string, domain: DomainName) =>
        orWhenNotFound(
          false,
          getAll(`/zones/${zone}/email/sending/subdomains`, sendingSubdomain).pipe(
            Effect.map((subdomains) =>
              subdomains.some(
                (subdomain) => subdomain.enabled && subdomain.name === domain
              )
            )
          )
        )

      const accountNotFound = (error: CloudflareError) =>
        error.kind === 'notFound'
          ? new CloudflareError({
              kind: 'notFound',
              message:
                'Cloudflare could not find the account (HTTP 404). Check CLOUDFLARE_ACCOUNT_ID.'
            })
          : error

      return Cloudflare.of({
        // GET /accounts/:account/access/apps?domain=<hostname>&exact=true,
        // then GET /accounts/:account/access/apps/:app/policies. Both paged.
        accessPolicyEmails: () =>
          Effect.gen(function* () {
            const applications = yield* getAll(
              `/accounts/${settings.accountId}/access/apps`,
              accessApplication,
              { domain: settings.hostname, exact: 'true' }
            )
            const application = applications.find(
              (candidate) => candidate.domain === settings.hostname
            )

            if (application === undefined) {
              return []
            }

            const policies = yield* getAll(
              `/accounts/${settings.accountId}/access/apps/${application.id}/policies`,
              accessPolicy
            )

            return policies
              .filter((policy) => policy.decision === 'allow')
              .flatMap((policy) => policy.include ?? [])
              .flatMap((rule) => {
                const email =
                  rule.email === undefined
                    ? undefined
                    : decodeEmailAddress(rule.email.email)

                return email?._tag === 'Some' ? [email.value] : []
              })
          }).pipe(Effect.mapError(accountNotFound)),

        domainSetup: (domain) =>
          Effect.gen(function* () {
            const zone = yield* zoneId(domain)

            if (zone === null) {
              return {
                catchAllPointsToWorker: false,
                domain,
                foreignMxHosts: [],
                foreignRoutingRuleCount: 0,
                routingEnabled: false,
                sendingOnboarded: false,
                zoneId: null
              }
            }

            return {
              catchAllPointsToWorker: yield* catchAllPointsToWorker(zone),
              domain,
              foreignMxHosts: yield* foreignMxHosts(zone, domain),
              foreignRoutingRuleCount: yield* foreignRoutingRuleCount(zone),
              routingEnabled: yield* routingEnabled(zone),
              sendingOnboarded: yield* sendingOnboarded(zone, domain),
              zoneId: zone
            }
          })
      })
    })
  )
}
