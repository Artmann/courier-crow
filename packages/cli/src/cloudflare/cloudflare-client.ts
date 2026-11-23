import { EmailAddress } from '@mailbox/core'
import type { DomainName } from '@mailbox/core'
import { Context, Effect, Layer, Schema } from 'effect'
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse
} from 'effect/http'

import type { DomainSetup } from './cloudflare-state'

export class CloudflareError extends Schema.TaggedError<CloudflareError>()(
  'CloudflareError',
  {
    kind: Schema.Literals(['forbidden', 'notFound', 'other']),
    message: Schema.String
  }
) {}

interface CloudflareShape {
  // Empty when the Access application does not exist yet.
  accessPolicyEmails: () => Effect.Effect<
    readonly EmailAddress[],
    CloudflareError
  >
  domainSetup: (
    domain: DomainName
  ) => Effect.Effect<DomainSetup, CloudflareError>
}

export class Cloudflare extends Context.Service<Cloudflare, CloudflareShape>()(
  'Cloudflare'
) {}

// The name of the Worker that deploy creates and the Access application.
export const workerName = 'mailbox'
export const accessApplicationName = 'Mailbox'

// ---------------------------------------------------------------------------
// Fake

export interface CloudflareFakeOptions {
  accessPolicyEmails?: readonly EmailAddress[]
  domains?: Readonly<Record<string, Partial<Omit<DomainSetup, 'domain'>>>>
  // Every call fails with this error.
  failure?: CloudflareError
}

// A zone that exists and has nothing set up, unless the options say otherwise.
export function CloudflareFake(
  options: CloudflareFakeOptions = {}
): Layer.Layer<Cloudflare> {
  return Layer.succeed(
    Cloudflare,
    Cloudflare.of({
      accessPolicyEmails: () =>
        options.failure === undefined
          ? Effect.succeed(options.accessPolicyEmails ?? [])
          : Effect.fail(options.failure),

      domainSetup: (domain) =>
        options.failure === undefined
          ? Effect.succeed({
              catchAllPointsToWorker: false,
              domain,
              foreignMxHosts: [],
              foreignRoutingRuleCount: 0,
              routingEnabled: false,
              sendingOnboarded: false,
              zoneId: 'zone-1',
              ...options.domains?.[domain]
            })
          : Effect.fail(options.failure)
    })
  )
}

// ---------------------------------------------------------------------------
// Live

const apiUrl = 'https://api.cloudflare.com/client/v4'
const pageSize = 50
const timeout = '30 seconds'

const envelope = Schema.Struct({
  result: Schema.Unknown,
  result_info: Schema.optional(
    Schema.Struct({ total_pages: Schema.optional(Schema.Number) })
  )
})

const errorEnvelope = Schema.Struct({
  errors: Schema.optional(
    Schema.Array(Schema.Struct({ message: Schema.optional(Schema.String) }))
  )
})

const decodeErrorEnvelope = Schema.decodeUnknownOption(errorEnvelope)

export interface CloudflarePage<Value> {
  result: Value
  totalPages: number
}

// Turns one Cloudflare response into the decoded result, or a CloudflareError
// that says what to do. 401 and 403 are both about the token.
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

    if (response.status === 401 || response.status === 403) {
      return yield* new CloudflareError({
        kind: 'forbidden',
        message: `Cloudflare refused the request (HTTP ${response.status}). Check that CLOUDFLARE_API_TOKEN is valid and has the permissions it needs.`
      })
    }

    if (response.status === 404) {
      return yield* new CloudflareError({
        kind: 'notFound',
        message:
          'Cloudflare could not find what was asked for (HTTP 404). Check CLOUDFLARE_ACCOUNT_ID.'
      })
    }

    if (response.status < 200 || response.status >= 300) {
      const detail = decodeErrorEnvelope(body)
      const first =
        detail._tag === 'Some' ? detail.value.errors?.[0]?.message : undefined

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
  token: string
}

const zoneList = Schema.Array(Schema.Struct({ id: Schema.String }))
const routingSettings = Schema.Struct({ enabled: Schema.Boolean })
const dnsRecords = Schema.Array(
  Schema.Struct({ content: Schema.String, type: Schema.String })
)
const routingRules = Schema.Array(Schema.Struct({}))
const catchAllRule = Schema.Struct({
  actions: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      value: Schema.optional(Schema.Array(Schema.String))
    })
  ),
  enabled: Schema.Boolean
})
const sendingSubdomains = Schema.Array(
  Schema.Struct({ enabled: Schema.Boolean, name: Schema.String })
)
const accessApplications = Schema.Array(Schema.Struct({ id: Schema.String }))
const accessPolicies = Schema.Array(
  Schema.Struct({
    decision: Schema.String,
    include: Schema.optional(
      Schema.Array(
        Schema.Struct({
          email: Schema.optional(Schema.Struct({ email: Schema.String }))
        })
      )
    )
  })
)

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

      // GET /zones?name=<domain>&account.id=<account>
      const zoneId = (domain: DomainName) =>
        get('/zones', zoneList, {
          'account.id': settings.accountId,
          name: domain,
          per_page: '1'
        }).pipe(Effect.map((page) => page.result[0]?.id ?? null))

      // GET /zones/:zone/email/routing
      const routingEnabled = (zone: string) =>
        get(`/zones/${zone}/email/routing`, routingSettings).pipe(
          Effect.map((page) => page.result.enabled)
        )

      // GET /zones/:zone/dns_records?type=MX
      const foreignMxHosts = (zone: string) =>
        get(`/zones/${zone}/dns_records`, dnsRecords, {
          per_page: String(pageSize),
          type: 'MX'
        }).pipe(
          Effect.map((page) =>
            page.result
              .filter((record) => record.type === 'MX')
              .map((record) => record.content)
              .filter((host) => !isCloudflareMxHost(host))
          )
        )

      // GET /zones/:zone/email/routing/rules (does not list the catch-all)
      const foreignRoutingRuleCount = (zone: string) =>
        Effect.gen(function* () {
          let count = 0
          let page = 1
          let totalPages = 1

          while (page <= totalPages) {
            const rules = yield* get(
              `/zones/${zone}/email/routing/rules`,
              routingRules,
              { page: String(page), per_page: String(pageSize) }
            )

            count += rules.result.length
            totalPages = rules.totalPages
            page += 1
          }

          return count
        })

      // GET /zones/:zone/email/routing/rules/catch_all
      const catchAllPointsToWorker = (zone: string) =>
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

      // GET /zones/:zone/email/sending/subdomains
      const sendingOnboarded = (zone: string, domain: DomainName) =>
        get(`/zones/${zone}/email/sending/subdomains`, sendingSubdomains).pipe(
          Effect.map((page) =>
            page.result.some(
              (subdomain) => subdomain.enabled && subdomain.name === domain
            )
          )
        )

      return Cloudflare.of({
        // GET /accounts/:account/access/apps?name=Mailbox&exact=true, then
        // GET /accounts/:account/access/apps/:app/policies
        accessPolicyEmails: () =>
          Effect.gen(function* () {
            const applications = yield* get(
              `/accounts/${settings.accountId}/access/apps`,
              accessApplications,
              {
                exact: 'true',
                name: accessApplicationName,
                per_page: String(pageSize)
              }
            )
            const application = applications.result[0]

            if (application === undefined) {
              return []
            }

            const policies = yield* get(
              `/accounts/${settings.accountId}/access/apps/${application.id}/policies`,
              accessPolicies
            )

            return policies.result
              .filter((policy) => policy.decision === 'allow')
              .flatMap((policy) => policy.include ?? [])
              .flatMap((rule) => {
                const email =
                  rule.email === undefined
                    ? undefined
                    : decodeEmailAddress(rule.email.email)

                return email?._tag === 'Some' ? [email.value] : []
              })
          }),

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
              foreignMxHosts: yield* foreignMxHosts(zone),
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
