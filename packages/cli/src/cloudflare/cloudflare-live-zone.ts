import type { DomainName } from '@couriercrow/core'
import { Effect, Schema } from 'effect'

import { printable } from '../printable'
import { catchAllRuleName } from '../product'
import { CloudflareError, workerName } from './cloudflare-client'
import type { CloudflareShape } from './cloudflare-client'
import {
  accountNotFound,
  paidPlanMessage,
  segment
} from './cloudflare-live-api'
import type { Interpret, LiveApi } from './cloudflare-live-api'

const zoneItem = Schema.Struct({ id: Schema.String })
const routingSettings = Schema.Struct({ enabled: Schema.Boolean })
const dnsRecord = Schema.Struct({
  content: Schema.String,
  id: Schema.optional(Schema.String),
  name: Schema.String,
  priority: Schema.optional(Schema.Number),
  type: Schema.String
})
// The rules list may or may not include the catch-all rule, which has the
// matcher type "all". It is never one of the "other" rules.
const routingRule = Schema.Struct({
  actions: Schema.optional(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        value: Schema.optional(Schema.Array(Schema.String))
      })
    )
  ),
  id: Schema.optional(Schema.String),
  matchers: Schema.optional(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        value: Schema.optional(Schema.String)
      })
    )
  )
})

// What a rule matches and does, in words: "sales@acme.dev → forward to x@y.z".
function describeRule(rule: Schema.Schema.Type<typeof routingRule>): string {
  const matches = (rule.matchers ?? []).map((matcher) =>
    matcher.type === 'all' ? 'all mail' : (matcher.value ?? matcher.type)
  )
  const actions = (rule.actions ?? []).map((action) => {
    const values = (action.value ?? []).join(', ')

    if (action.type === 'forward') {
      return `forward to ${values}`
    }

    if (action.type === 'worker') {
      return `send to the Worker ${values}`
    }

    return action.type
  })

  return printable(
    matches.length === 0 && actions.length === 0
      ? (rule.id ?? 'unknown rule')
      : [matches.join(', '), actions.join(', ')]
          .filter((part) => part !== '')
          .join(' → ')
  )
}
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

export function isCloudflareMxHost(host: string): boolean {
  return /(^|\.)mx\.cloudflare\.net\.?$/i.test(host)
}

function isOtherRule(rule: Schema.Schema.Type<typeof routingRule>): boolean {
  return !(rule.matchers ?? []).some((matcher) => matcher.type === 'all')
}

// What the sending onboarding call says that no other call does.
const interpretSending: Interpret = (status, messages) => {
  const text = messages.join(' ')

  if (/workers paid|paid plan/i.test(text)) {
    return new CloudflareError({
      kind: 'paidPlanRequired',
      message: paidPlanMessage
    })
  }

  if (status === 409 || /already (exists|onboarded|enabled)/i.test(text)) {
    return new CloudflareError({
      kind: 'alreadyExists',
      message: printable(messages[0] ?? 'The sending domain exists already.')
    })
  }

  return undefined
}

export function zoneMethods(
  api: LiveApi
): Pick<
  CloudflareShape,
  | 'deleteDnsRecord'
  | 'deleteRoutingRule'
  | 'disableCatchAll'
  | 'domainSetup'
  | 'enableRouting'
  | 'foreignMxRecords'
  | 'onboardSending'
  | 'routingRules'
  | 'setCatchAll'
> {
  // Email Routing answers 404 for a zone that never enabled it. That means
  // "not enabled", not a failure.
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
    api
      .get('/zones', Schema.Array(zoneItem), {
        'account.id': api.accountId,
        name: domain,
        per_page: '1'
      })
      .pipe(
        Effect.map((page) => page.result[0]?.id ?? null),
        Effect.mapError(accountNotFound)
      )

  // GET /zones/:zone/email/routing
  const routingEnabled = (zone: string) =>
    orWhenNotFound(
      false,
      api
        .get(`/zones/${segment(zone)}/email/routing`, routingSettings)
        .pipe(Effect.map((page) => page.result.enabled))
    )

  // GET /zones/:zone/dns_records?type=MX. Only records at the apex count.
  const mxRecords = (zone: string, domain: DomainName) =>
    api
      .getAll(`/zones/${segment(zone)}/dns_records`, dnsRecord, 'DNS records', {
        type: 'MX'
      })
      .pipe(
        Effect.map((records) =>
          records.filter(
            (record) =>
              record.type === 'MX' &&
              record.name === domain &&
              !isCloudflareMxHost(record.content)
          )
        )
      )

  // GET /zones/:zone/email/routing/rules, without the catch-all rule
  const otherRules = (zone: string) =>
    orWhenNotFound(
      [],
      api
        .getAll(
          `/zones/${segment(zone)}/email/routing/rules`,
          routingRule,
          'Email Routing rules'
        )
        .pipe(Effect.map((rules) => rules.filter(isOtherRule)))
    )

  // GET /zones/:zone/email/routing/rules/catch_all
  const catchAllPointsToWorker = (zone: string) =>
    orWhenNotFound(
      false,
      api
        .get(
          `/zones/${segment(zone)}/email/routing/rules/catch_all`,
          catchAllRule
        )
        .pipe(
          Effect.map(
            (page) =>
              page.result.enabled &&
              page.result.actions.some(
                (action) =>
                  action.type === 'worker' && action.value?.[0] === workerName
              )
          )
        )
    )

  // GET /zones/:zone/email/sending/subdomains
  const sendingOnboarded = (zone: string, domain: DomainName) =>
    orWhenNotFound(
      false,
      api
        .getAll(
          `/zones/${segment(zone)}/email/sending/subdomains`,
          sendingSubdomain,
          'sending domains'
        )
        .pipe(
          Effect.map((subdomains) =>
            subdomains.some(
              (subdomain) => subdomain.enabled && subdomain.name === domain
            )
          )
        )
    )

  const catchAllPath = (zone: string) =>
    `/zones/${segment(zone)}/email/routing/rules/catch_all`

  return {
    // DELETE /zones/:zone/dns_records/:record
    deleteDnsRecord: (zone, record) =>
      api.remove(`/zones/${segment(zone.id)}/dns_records/${segment(record)}`),

    // DELETE /zones/:zone/email/routing/rules/:rule
    deleteRoutingRule: (zone, rule) =>
      api.remove(
        `/zones/${segment(zone.id)}/email/routing/rules/${segment(rule)}`
      ),

    // PUT /zones/:zone/email/routing/rules/catch_all with enabled false
    disableCatchAll: (zone) =>
      api
        .write(
          'PUT',
          catchAllPath(zone.id),
          {
            actions: [{ type: 'drop' }],
            enabled: false,
            matchers: [{ type: 'all' }],
            name: catchAllRuleName
          },
          Schema.Unknown
        )
        .pipe(Effect.asVoid),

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
          foreignMxHosts: (yield* mxRecords(zone, domain)).map(
            (record) => record.content
          ),
          foreignRoutingRuleCount: (yield* otherRules(zone)).length,
          routingEnabled: yield* routingEnabled(zone),
          sendingOnboarded: yield* sendingOnboarded(zone, domain),
          zoneId: zone
        }
      }),

    // POST /zones/:zone/email/routing/dns (adds the MX and SPF records).
    // No name: Cloudflare takes `name` for a subdomain and answers 422
    // ("must be a subdomain") when it is the zone's own domain.
    enableRouting: (zone) =>
      api
        .write(
          'POST',
          `/zones/${segment(zone.id)}/email/routing/dns`,
          {},
          Schema.Unknown
        )
        .pipe(Effect.asVoid),

    // The same MX read as the plan, with the ids
    foreignMxRecords: (zone) =>
      mxRecords(zone.id, zone.domain).pipe(
        Effect.map((records) =>
          records.flatMap((record) =>
            record.id === undefined
              ? []
              : [
                  {
                    host: record.content,
                    id: record.id,
                    priority: record.priority ?? 0
                  }
                ]
          )
        )
      ),

    // POST /zones/:zone/email/sending/subdomains
    onboardSending: (zone) =>
      api
        .write(
          'POST',
          `/zones/${segment(zone.id)}/email/sending/subdomains`,
          { name: zone.domain },
          Schema.Unknown,
          interpretSending
        )
        .pipe(Effect.asVoid),

    routingRules: (zone) =>
      otherRules(zone.id).pipe(
        Effect.map((rules) =>
          rules.flatMap((rule) =>
            rule.id === undefined
              ? []
              : [{ description: describeRule(rule), id: rule.id }]
          )
        )
      ),

    // PUT /zones/:zone/email/routing/rules/catch_all
    setCatchAll: (zone) =>
      api
        .write(
          'PUT',
          catchAllPath(zone.id),
          {
            actions: [{ type: 'worker', value: [workerName] }],
            enabled: true,
            matchers: [{ type: 'all' }],
            name: catchAllRuleName
          },
          Schema.Unknown
        )
        .pipe(Effect.asVoid)
  }
}
