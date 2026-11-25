import type { DomainName, EmailAddress } from '@couriercrow/core'
import { Context, Effect, Layer, Option, Schema } from 'effect'

import {
  applicationName,
  appsPolicyName,
  deployPolicyName,
  peoplePolicyName,
  resourceName,
  unsubscribeApplicationName,
  unsubscribePolicyName
} from '../product'
import type { PermissionArea } from '../permissions'
import type { DomainSetup } from './cloudflare-state'

// forbidden: the token is valid but lacks a permission (HTTP 403).
// unauthorized: Cloudflare does not accept the token at all (HTTP 401 or an
// invalid-token error code).
// paidPlanRequired and alreadyExists: only the sending onboarding call says
// these, see cloudflare-live-zone.ts.
export class CloudflareError extends Schema.TaggedError<CloudflareError>()(
  'CloudflareError',
  {
    kind: Schema.Literals([
      'alreadyExists',
      'forbidden',
      'notFound',
      'other',
      'paidPlanRequired',
      'unauthorized'
    ]),
    message: Schema.String
  }
) {}

// A zone of the account, as the write calls need it.
export interface Zone {
  domain: DomainName
  id: string
}

export interface AccessApplication {
  // The audience tag the Worker checks in the Access token.
  audience: string
  id: string
}

// The settings of an Access application that deploy keeps as it created them.
export interface AccessApplicationSettings {
  id: string
  // None when Cloudflare's answer has no such field. Some(null) when the
  // field is there without a value.
  sameSiteCookie: Option.Option<string | null>
}

export interface AccessPolicy {
  decision: string
  id: string
  name: string
  // The service tokens this policy lets through.
  serviceTokenIds: readonly string[]
}

export type AccessRule =
  | { _tag: 'Email'; email: EmailAddress }
  | { _tag: 'Everyone' }
  | { _tag: 'ServiceToken'; tokenId: string }

export interface AccessPolicyInput {
  // bypass: no Access check at all. Only for the unsubscribe page.
  decision: 'allow' | 'bypass' | 'non_identity'
  include: readonly AccessRule[]
  name: string
}

// The fields of a self-hosted Access application that the update (PUT
// /access/apps/:app) takes, from Cloudflare's API reference. Ids, the
// audience, timestamps and anything not listed are left out, and so are
// `policies`: sent as objects they would be taken as changes to them.
// `mfa_config`, `oauth_configuration` and `scim_config` are left out too:
// they hold secrets or a shape of their own that a read does not give back
// as written (spike question 14 checks that a PUT without them keeps them).
export const writableApplicationFields = [
  'allow_authenticate_via_warp',
  'allow_iframe',
  'allowed_idps',
  'app_launcher_visible',
  'auto_redirect_to_identity',
  'cors_headers',
  'custom_deny_message',
  'custom_deny_url',
  'custom_non_identity_deny_url',
  'custom_pages',
  'destinations',
  'domain',
  'eager_redirect_cookie_setting',
  'enable_binding_cookie',
  'http_only_cookie_attribute',
  'logo_url',
  'name',
  'options_preflight_bypass',
  'path_cookie_attribute',
  'read_service_tokens_from_header',
  'same_site_cookie_attribute',
  'self_hosted_domains',
  'service_auth_401_redirect',
  'session_duration',
  'skip_interstitial',
  'tags',
  'type',
  'use_clientless_isolation_app_launcher_url'
] as const

// The update of an application as it was read: its writable fields as they
// are, with the session cookie set to Lax.
export function applicationUpdateBody(
  record: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  return {
    ...Object.fromEntries(
      writableApplicationFields.flatMap((field) =>
        Object.hasOwn(record, field) ? [[field, record[field]]] : []
      )
    ),
    same_site_cookie_attribute: 'lax'
  }
}

export interface ApplicationCoverage {
  // A public destination as its uri; anything else in a form that never
  // equals a hostname.
  destinations: readonly string[] | null
  domain: string | null
  selfHostedDomains: readonly string[] | null
}

// Reads the coverage fields of an application as Cloudflare answers it.
export function coverageOf(record: Readonly<Record<string, unknown>>): ApplicationCoverage {
  const destinations = record['destinations']
  const selfHosted = record['self_hosted_domains']

  return {
    destinations: Array.isArray(destinations)
      ? destinations.map((item: unknown) =>
          typeof item === 'object' &&
          item !== null &&
          'type' in item &&
          item.type === 'public' &&
          'uri' in item &&
          typeof item.uri === 'string'
            ? item.uri
            : JSON.stringify(item)
        )
      : null,
    domain: typeof record['domain'] === 'string' ? record['domain'] : null,
    selfHostedDomains: Array.isArray(selfHosted)
      ? selfHosted.map((item: unknown) =>
          typeof item === 'string' ? item : JSON.stringify(item)
        )
      : null
  }
}

// Whether an application covers exactly this path and nothing else: its
// domain, and its destinations and self-hosted domains when it has them.
export function coversExactly(coverage: ApplicationCoverage, path: string): boolean {
  const onlyPath = (list: readonly string[] | null) =>
    list === null || (list.length === 1 && list[0] === path)

  return (
    coverage.domain === path &&
    onlyPath(coverage.destinations) &&
    onlyPath(coverage.selfHostedDomains)
  )
}

// What the plan shows of an application's coverage.
export function describeCoverage(coverage: ApplicationCoverage): string {
  const all = [
    ...new Set([
      ...(coverage.domain === null ? [] : [coverage.domain]),
      ...(coverage.destinations ?? []),
      ...(coverage.selfHostedDomains ?? [])
    ])
  ]

  return all.length === 0 ? 'no domain' : all.join(', ')
}

// The Access application of the public unsubscribe page, by its domain.
export function unsubscribeDomain(hostname: string): string {
  return `${hostname}/u/*`
}

// The name of the app's own Access application, and of the unsubscribe page's
// application and policy. They come from product.ts.
export const mailboxApplicationName = applicationName

export { unsubscribeApplicationName, unsubscribePolicyName }

export interface ServiceToken {
  clientId: string
  // Cloudflare shows the secret only once, when the token is created.
  clientSecret: string
  id: string
}

export interface ServiceTokenSummary {
  clientId: string
  id: string
  name: string
}

// An Email Routing rule that is not the catch-all, with what it matches and
// does in words, for the plan.
export interface RoutingRule {
  description: string
  id: string
}

export interface MxRecord {
  host: string
  id: string
  priority: number
}

export interface CloudflareShape {
  // What an Access application covers, as Cloudflare reads it back: its
  // domain, and its destinations and self-hosted domains when it has those
  // fields (null when not). None when the application is gone.
  accessApplicationCoverage: (
    application: string
  ) => Effect.Effect<Option.Option<ApplicationCoverage>, CloudflareError>
  // None when there is no Access application on this hostname.
  accessApplicationSettings: (
    hostname: string
  ) => Effect.Effect<Option.Option<AccessApplicationSettings>, CloudflareError>
  accessPolicies: (
    application: string
  ) => Effect.Effect<readonly AccessPolicy[], CloudflareError>
  // Empty when the Access application does not exist yet.
  accessPolicyEmails: () => Effect.Effect<
    readonly EmailAddress[],
    CloudflareError
  >
  accessTeamDomain: () => Effect.Effect<string, CloudflareError>
  // Whether the account is on Workers Paid. Fails forbidden when the token
  // may not read the account's subscriptions (that needs Billing Read).
  accountPlan: () => Effect.Effect<AccountPlan, CloudflareError>
  createAccessApplication: (
    hostname: string
  ) => Effect.Effect<AccessApplication, CloudflareError>
  createAccessPolicy: (
    application: string,
    policy: AccessPolicyInput
  ) => Effect.Effect<void, CloudflareError>
  createBucket: (name: string) => Effect.Effect<void, CloudflareError>
  createDatabase: (name: string) => Effect.Effect<string, CloudflareError>
  createServiceToken: (
    name: string
  ) => Effect.Effect<ServiceToken, CloudflareError>
  // A self-hosted application for <hostname>/u/* alone. Its policy is
  // created on its own.
  createUnsubscribeApplication: (
    hostname: string
  ) => Effect.Effect<AccessApplication, CloudflareError>
  // An application that is gone already is not an error: notFound.
  deleteAccessApplication: (
    application: string
  ) => Effect.Effect<void, CloudflareError>
  deleteAccessPolicy: (
    application: string,
    policy: string
  ) => Effect.Effect<void, CloudflareError>
  // A record or rule that is gone already is not an error: notFound.
  deleteDnsRecord: (
    zone: Zone,
    record: string
  ) => Effect.Effect<void, CloudflareError>
  deleteRoutingRule: (
    zone: Zone,
    rule: string
  ) => Effect.Effect<void, CloudflareError>
  deleteServiceToken: (token: string) => Effect.Effect<void, CloudflareError>
  disableCatchAll: (zone: Zone) => Effect.Effect<void, CloudflareError>
  domainSetup: (
    domain: DomainName
  ) => Effect.Effect<DomainSetup, CloudflareError>
  enableRouting: (zone: Zone) => Effect.Effect<void, CloudflareError>
  findAccessApplication: (
    hostname: string
  ) => Effect.Effect<Option.Option<AccessApplication>, CloudflareError>
  findBucket: (name: string) => Effect.Effect<boolean, CloudflareError>
  // The id of the database, when there is one with that name.
  findDatabase: (
    name: string
  ) => Effect.Effect<Option.Option<string>, CloudflareError>
  // MX records at the apex that Cloudflare Email Routing does not own.
  foreignMxRecords: (
    zone: Zone
  ) => Effect.Effect<readonly MxRecord[], CloudflareError>
  // The types of the sign-in methods (identity providers) Zero Trust lists,
  // for example onetimepin.
  identityProviderTypes: () => Effect.Effect<readonly string[], CloudflareError>
  // Throws alreadyExists when the sending domain is onboarded already.
  onboardSending: (zone: Zone) => Effect.Effect<void, CloudflareError>
  // The app's own Access applications deploy made, for any hostname: named
  // "Courier Crow", on a domain without a path.
  mailboxApplications: () => Effect.Effect<
    readonly { domain: string; id: string }[],
    CloudflareError
  >
  // One harmless read in an area, so forbidden tells that the token lacks
  // its permission. Zone areas read in the zone given and need one.
  probePermission: (
    area: PermissionArea,
    zone: Zone | undefined
  ) => Effect.Effect<void, CloudflareError>
  // Ends the open Access sessions of one person.
  revokeAccessSessions: (email: string) => Effect.Effect<void, CloudflareError>
  // Email Routing rules, not counting the catch-all rule.
  routingRules: (
    zone: Zone
  ) => Effect.Effect<readonly RoutingRule[], CloudflareError>
  serviceTokens: () => Effect.Effect<
    readonly ServiceTokenSummary[],
    CloudflareError
  >
  setCatchAll: (zone: Zone) => Effect.Effect<void, CloudflareError>
  // Reads the application and sends it back with only the session cookie
  // set to SameSite=Lax, so settings changed by hand stay.
  updateAccessApplication: (
    application: string
  ) => Effect.Effect<void, CloudflareError>
  updateAccessPolicy: (
    application: string,
    policy: string,
    input: AccessPolicyInput
  ) => Effect.Effect<void, CloudflareError>
  // The unsubscribe applications deploy made, for any hostname: named
  // "Courier Crow unsubscribe page", on a domain that ends in /u/*.
  unsubscribeApplications: () => Effect.Effect<
    readonly { domain: string; id: string }[],
    CloudflareError
  >
  // Whether Cloudflare accepts the token and it is active.
  verifyToken: () => Effect.Effect<boolean, CloudflareError>
  // Whether a Worker with this name exists in the account.
  workerExists: (name: string) => Effect.Effect<boolean, CloudflareError>
  // The id of the zone with exactly this name in the account.
  zoneIdOf: (name: string) => Effect.Effect<Option.Option<string>, CloudflareError>
}

// paid: a subscription names Workers Paid. unrecognised: anything else.
// Cloudflare documents no marker of Workers Free, so no answer proves it.
export type AccountPlan = 'paid' | 'unrecognised'

export class Cloudflare extends Context.Service<Cloudflare, CloudflareShape>()(
  'Cloudflare'
) {}

// The name of the Worker that deploy creates.
export const workerName = resourceName

export interface CloudflareFakeOptions {
  // Fails only the Access calls that read.
  accessFailure?: CloudflareError
  // False: Zero Trust was never set up, so there is no Access organization.
  accessOrganization?: boolean
  // paid when not given. Use `failures` for a plan that cannot be read.
  accountPlan?: AccountPlan
  // Areas the token cannot read (crow doctor's probes answer forbidden).
  forbiddenAreas?: readonly PermissionArea[]
  // Zone areas the token cannot read in one zone, by the zone's name.
  forbiddenZoneAreas?: Readonly<Record<string, readonly PermissionArea[]>>
  // The types of the sign-in methods Zero Trust lists. One-time PIN when not
  // given.
  identityProviders?: readonly string[]
  // False: Cloudflare does not accept the token as active.
  tokenActive?: boolean
  // What an application update sends. The real body when not given; tests
  // of the fake itself pass another.
  applicationUpdateBody?: (record: Readonly<Record<string, unknown>>) => Record<string, unknown>
  // The SameSite setting of an existing Access application, by hostname.
  // Lax when not given. undefined: the field is missing from the answer.
  accessApplicationCookies?: Readonly<Record<string, string | null | undefined>>
  // Other fields of an existing Access application, by hostname, as if they
  // were set by hand.
  accessApplicationFields?: Readonly<Record<string, Record<string, unknown>>>
  // An Access application that exists already, by hostname.
  accessApplications?: Readonly<Record<string, AccessApplication>>
  accessPolicyEmails?: readonly EmailAddress[]
  // A policy "Courier Crow apps" (id policy-apps-seed) that lets these token ids
  // through.
  appsPolicyTokenIds?: readonly string[]
  // Names of buckets and databases that exist already.
  buckets?: readonly string[]
  databases?: readonly string[]
  // A policy "Courier Crow deploy" that lets this token id through.
  deployPolicyTokenId?: string
  domains?: Readonly<Record<string, Partial<Omit<DomainSetup, 'domain'>>>>
  // Fails every call.
  failure?: CloudflareError
  // Fails one method, by its name, until the entry is deleted.
  failures?: Record<string, CloudflareError>
  // Fails one method on its nth call only. Calls are counted from 1 over the
  // life of the fake.
  failuresOnCall?: Record<string, { call: number; error: CloudflareError }>
  serviceTokens?: readonly ServiceTokenSummary[]
  teamDomain?: string
  // Applications that have the bypass policy "Courier Crow unsubscribe"
  // already.
  unsubscribePolicyApplicationIds?: readonly string[]
  // The domain Cloudflare gives an unsubscribe application it creates.
  // <hostname>/u/* when not given.
  createdUnsubscribeDomain?: string
  // Names of Workers that exist already.
  workers?: readonly string[]
}

interface FakeDomain {
  catchAllPointsToWorker: boolean
  mxRecords: { host: string; id: string; priority: number }[]
  routingEnabled: boolean
  routingRules: { id: string }[]
  sendingOnboarded: boolean
  zoneId: string | null
}

export interface FakePolicy extends AccessPolicy {
  // Only the policies of the unsubscribe application say which one they
  // belong to; the others belong to the app's application.
  applicationId?: string
  include: readonly AccessRule[]
}

// The live state of a fake, for tests that count what exists or change the
// world while deploy waits for the person.
export interface CloudflareFakeInspect {
  addMxRecord: (domain: string, host: string) => void
  // The application object as Cloudflare would answer it.
  applicationRecord: (hostname: string) => Record<string, unknown> | undefined
  applications: Map<string, AccessApplication>
  buckets: Set<string>
  databases: Map<string, string>
  policies: FakePolicy[]
  removeMxRecord: (domain: string, id: string) => void
  revokedSessions: string[]
  tokens: Map<string, ServiceTokenSummary>
  workers: Set<string>
}

// A zone that exists and has nothing set up, unless the options say otherwise.
// Writes change what the reads answer, so a second plan sees what was applied.
// Every call is added to `calls` in the order it happens.
export function CloudflareFake(
  options: CloudflareFakeOptions = {},
  calls: string[] = [],
  inspect: Partial<CloudflareFakeInspect> = {}
): Layer.Layer<Cloudflare> {
  const databases = new Map<string, string>(
    (options.databases ?? []).map((name) => [name, `database-${name}`])
  )
  const buckets = new Set<string>(options.buckets ?? [])
  const applications = new Map<string, AccessApplication>(
    Object.entries(options.accessApplications ?? {})
  )
  const cookies = new Map<string, string | null | undefined>(
    Object.entries(options.accessApplicationCookies ?? {})
  )
  const applicationFields = new Map<string, Record<string, unknown>>(
    Object.entries(options.accessApplicationFields ?? {})
  )

  // What a GET of the application answers, like Cloudflare: the fields set
  // by hand, its id, audience and creation time, its policies as full
  // objects, and the cookie, which is missing when the options say undefined.
  const applicationRecord = (
    hostname: string
  ): Record<string, unknown> | undefined => {
    const found = applications.get(hostname)

    if (found === undefined) {
      return undefined
    }

    const cookie = cookies.has(hostname) ? cookies.get(hostname) : 'lax'

    return {
      ...applicationFields.get(hostname),
      aud: found.audience,
      created_at: '2026-01-01T00:00:00Z',
      id: found.id,
      policies: policiesOf(found.id).map((policy) => ({
        decision: policy.decision,
        id: policy.id,
        include: policy.include,
        name: policy.name
      })),
      ...(cookie === undefined ? {} : { same_site_cookie_attribute: cookie })
    }
  }
  const tokens = new Map<string, ServiceTokenSummary>(
    (options.serviceTokens ?? []).map((token) => [token.id, token])
  )
  const workers = new Set<string>(options.workers ?? [])
  const revokedSessions: string[] = []
  const policies: FakePolicy[] = [
    ...((options.accessPolicyEmails ?? []).length === 0
      ? []
      : [
          {
            decision: 'allow',
            id: 'policy-seed',
            include: (options.accessPolicyEmails ?? []).map((email) => ({
              _tag: 'Email' as const,
              email
            })),
            name: peoplePolicyName,
            serviceTokenIds: []
          }
        ]),
    ...(options.deployPolicyTokenId === undefined
      ? []
      : [
          {
            decision: 'non_identity',
            id: 'policy-deploy-seed',
            include: [
              {
                _tag: 'ServiceToken' as const,
                tokenId: options.deployPolicyTokenId
              }
            ],
            name: deployPolicyName,
            serviceTokenIds: [options.deployPolicyTokenId]
          }
        ]),
    ...(options.appsPolicyTokenIds === undefined
      ? []
      : [
          {
            decision: 'non_identity',
            id: 'policy-apps-seed',
            include: options.appsPolicyTokenIds.map((tokenId) => ({
              _tag: 'ServiceToken' as const,
              tokenId
            })),
            name: appsPolicyName,
            serviceTokenIds: [...options.appsPolicyTokenIds]
          }
        ]),
    ...(options.unsubscribePolicyApplicationIds ?? []).map((applicationId) => ({
      applicationId,
      decision: 'bypass',
      id: `policy-unsubscribe-${applicationId}`,
      include: [{ _tag: 'Everyone' as const }],
      name: unsubscribePolicyName,
      serviceTokenIds: []
    }))
  ]

  // The ids of the unsubscribe applications. Their policies are their own;
  // every other policy belongs to the app's application.
  const unsubscribeApplicationIds = (): Set<string> =>
    new Set(
      [...applications.entries()]
        .filter(([domain]) => domain.endsWith('/u/*'))
        .map(([, found]) => found.id)
    )

  const policiesOf = (application: string): FakePolicy[] =>
    unsubscribeApplicationIds().has(application)
      ? policies.filter((policy) => policy.applicationId === application)
      : policies.filter((policy) => policy.applicationId === undefined)
  const domains = new Map<string, FakeDomain>()
  const callCounts = new Map<string, number>()
  let counter = 0

  const nextId = (prefix: string): string => {
    counter += 1

    return `${prefix}-${counter}`
  }

  const domainState = (domain: string): FakeDomain => {
    const found = domains.get(domain)

    if (found !== undefined) {
      return found
    }

    const given = options.domains?.[domain]
    const created: FakeDomain = {
      catchAllPointsToWorker: given?.catchAllPointsToWorker ?? false,
      mxRecords: (given?.foreignMxHosts ?? []).map((host, index) => ({
        host,
        id: `mx-${domain}-${index}`,
        priority: 10 * (index + 1)
      })),
      routingEnabled: given?.routingEnabled ?? false,
      routingRules: Array.from(
        { length: given?.foreignRoutingRuleCount ?? 0 },
        (_, index) => ({ id: `rule-${domain}-${index}` })
      ),
      sendingOnboarded: given?.sendingOnboarded ?? false,
      zoneId:
        given !== undefined && 'zoneId' in given
          ? (given.zoneId ?? null)
          : 'zone-1'
    }

    domains.set(domain, created)

    return created
  }

  inspect.addMxRecord = (domain, host) => {
    const state = domainState(domain)

    state.mxRecords.push({
      host,
      id: `mx-${domain}-late-${state.mxRecords.length}`,
      priority: 99
    })
  }
  inspect.removeMxRecord = (domain, id) => {
    const state = domainState(domain)

    state.mxRecords = state.mxRecords.filter((record) => record.id !== id)
  }
  inspect.applicationRecord = applicationRecord
  inspect.applications = applications
  inspect.buckets = buckets
  inspect.databases = databases
  inspect.policies = policies
  inspect.revokedSessions = revokedSessions
  inspect.tokens = tokens
  inspect.workers = workers

  // Records the call, then fails or runs the change.
  // `run` may return a CloudflareError to fail with it.
  const call = <Value>(
    method: string,
    detail: string,
    run: () => Value | CloudflareError,
    failure: CloudflareError | undefined = options.failure
  ): Effect.Effect<Value, CloudflareError> =>
    Effect.suspend(() => {
      calls.push(detail === '' ? method : `${method} ${detail}`)

      const count = (callCounts.get(method) ?? 0) + 1

      callCounts.set(method, count)

      const onCall = options.failuresOnCall?.[method]
      const failed =
        failure ??
        options.failures?.[method] ??
        (onCall?.call === count ? onCall.error : undefined)

      if (failed !== undefined) {
        return Effect.fail(failed)
      }

      const result = run()

      return result instanceof CloudflareError
        ? Effect.fail(result)
        : Effect.succeed(result)
    })

  const gone = () =>
    new CloudflareError({ kind: 'notFound', message: 'It is gone (HTTP 404).' })

  const accessFailure = options.failure ?? options.accessFailure

  return Layer.succeed(
    Cloudflare,
    Cloudflare.of({
      accessApplicationCoverage: (application) =>
        call(
          'accessApplicationCoverage',
          application,
          () => {
            const domain = [...applications.entries()].find(
              ([, found]) => found.id === application
            )?.[0]
            const record = domain === undefined ? undefined : applicationRecord(domain)

            return record === undefined
              ? Option.none()
              : Option.some(coverageOf({ ...record, domain }))
          },
          accessFailure
        ),

      accessApplicationSettings: (hostname) =>
        call(
          'accessApplicationSettings',
          hostname,
          () =>
            Option.map(
              Option.fromNullishOr(applicationRecord(hostname)),
              (record) => ({
                id: String(record['id']),
                sameSiteCookie:
                  'same_site_cookie_attribute' in record
                    ? Option.some(
                        record['same_site_cookie_attribute'] as string | null
                      )
                    : Option.none()
              })
            ),
          accessFailure
        ),

      accessPolicies: (application) =>
        call(
          'accessPolicies',
          application,
          () =>
            policiesOf(application).map(({ decision, id, name, serviceTokenIds }) => ({
              decision,
              id,
              name,
              serviceTokenIds
            })),
          accessFailure
        ),

      accessPolicyEmails: () =>
        call(
          'accessPolicyEmails',
          '',
          () =>
            policies
              .filter((policy) => policy.decision === 'allow')
              .flatMap((policy) => policy.include)
              .flatMap((rule) => (rule._tag === 'Email' ? [rule.email] : [])),
          accessFailure
        ),

      accessTeamDomain: () =>
        call(
          'accessTeamDomain',
          '',
          () =>
            options.accessOrganization === false
              ? gone()
              : (options.teamDomain ?? 'acme.cloudflareaccess.com'),
          accessFailure
        ),

      accountPlan: () => call('accountPlan', '', () => options.accountPlan ?? 'paid'),

      createAccessApplication: (hostname) =>
        call('createAccessApplication', hostname, () => {
          const created = {
            audience: `audience-${hostname}`,
            id: nextId('application')
          }

          applications.set(hostname, created)

          return created
        }),

      createAccessPolicy: (application, policy) =>
        call('createAccessPolicy', `${application} ${policy.name}`, () => {
          policies.push({
            ...(unsubscribeApplicationIds().has(application) ? { applicationId: application } : {}),
            decision: policy.decision,
            id: nextId('policy'),
            include: policy.include,
            name: policy.name,
            serviceTokenIds: policy.include.flatMap((rule) =>
              rule._tag === 'ServiceToken' ? [rule.tokenId] : []
            )
          })
        }),

      createBucket: (name) =>
        call('createBucket', name, () => {
          buckets.add(name)
        }),

      createDatabase: (name) =>
        call('createDatabase', name, () => {
          const id = `database-${name}`

          databases.set(name, id)

          return id
        }),

      createServiceToken: (name) =>
        call('createServiceToken', name, () => {
          const id = nextId('token')

          tokens.set(id, { clientId: `client-${id}`, id, name })

          return {
            clientId: `client-${id}`,
            clientSecret: `secret-${id}`,
            id
          }
        }),

      createUnsubscribeApplication: (hostname) =>
        call('createUnsubscribeApplication', hostname, () => {
          const created = {
            audience: `audience-${unsubscribeDomain(hostname)}`,
            id: nextId('application')
          }

          applications.set(options.createdUnsubscribeDomain ?? unsubscribeDomain(hostname), created)

          return created
        }),

      // The application and its policies go.
      deleteAccessApplication: (application) =>
        call('deleteAccessApplication', application, () => {
          const domain = [...applications.entries()].find(
            ([, found]) => found.id === application
          )?.[0]

          if (domain === undefined) {
            return gone()
          }

          for (const policy of policiesOf(application)) {
            policies.splice(policies.indexOf(policy), 1)
          }

          applications.delete(domain)
        }),

      deleteAccessPolicy: (application, policy) =>
        call('deleteAccessPolicy', `${application} ${policy}`, () => {
          const index = policies.findIndex((candidate) => candidate.id === policy)

          if (index === -1) {
            return gone()
          }

          policies.splice(index, 1)
        }),

      deleteDnsRecord: (zone, record) =>
        call('deleteDnsRecord', `${zone.domain} ${record}`, () => {
          const state = domainState(zone.domain)

          if (!state.mxRecords.some((candidate) => candidate.id === record)) {
            return gone()
          }

          state.mxRecords = state.mxRecords.filter(
            (candidate) => candidate.id !== record
          )
        }),

      deleteRoutingRule: (zone, rule) =>
        call('deleteRoutingRule', `${zone.domain} ${rule}`, () => {
          const state = domainState(zone.domain)

          if (!state.routingRules.some((candidate) => candidate.id === rule)) {
            return gone()
          }

          state.routingRules = state.routingRules.filter(
            (candidate) => candidate.id !== rule
          )
        }),

      deleteServiceToken: (token) =>
        call('deleteServiceToken', token, () => {
          tokens.delete(token)
        }),

      disableCatchAll: (zone) =>
        call('disableCatchAll', zone.domain, () => {
          domainState(zone.domain).catchAllPointsToWorker = false
        }),

      domainSetup: (domain) =>
        call('domainSetup', domain, () => {
          const state = domainState(domain)

          return {
            catchAllPointsToWorker: state.catchAllPointsToWorker,
            domain,
            foreignMxHosts: state.mxRecords.map((record) => record.host),
            foreignRoutingRuleCount: state.routingRules.length,
            routingEnabled: state.routingEnabled,
            sendingOnboarded: state.sendingOnboarded,
            zoneId: state.zoneId
          }
        }),

      enableRouting: (zone) =>
        call('enableRouting', zone.domain, () => {
          domainState(zone.domain).routingEnabled = true
        }),

      findAccessApplication: (hostname) =>
        call(
          'findAccessApplication',
          hostname,
          () => Option.fromNullishOr(applications.get(hostname)),
          accessFailure
        ),

      findBucket: (name) =>
        call('findBucket', name, () => buckets.has(name)),

      findDatabase: (name) =>
        call('findDatabase', name, () =>
          Option.fromNullishOr(databases.get(name))
        ),

      foreignMxRecords: (zone) =>
        call('foreignMxRecords', zone.domain, () =>
          domainState(zone.domain).mxRecords.map((record) => ({ ...record }))
        ),

      identityProviderTypes: () =>
        call(
          'identityProviderTypes',
          '',
          () => options.identityProviders ?? ['onetimepin'],
          accessFailure
        ),

      // An application's name is "Courier Crow" unless its fields say
      // otherwise.
      mailboxApplications: () =>
        call(
          'mailboxApplications',
          '',
          () =>
            [...applications.entries()]
              .filter(
                ([domain]) =>
                  !domain.includes('/') &&
                  (applicationFields.get(domain)?.['name'] ?? mailboxApplicationName) ===
                    mailboxApplicationName
              )
              .map(([domain, found]) => ({ domain, id: found.id })),
          accessFailure
        ),

      onboardSending: (zone) =>
        call('onboardSending', zone.domain, () => {
          domainState(zone.domain).sendingOnboarded = true
        }),

      probePermission: (area, zone) =>
        call('probePermission', zone === undefined ? area : `${area} ${zone.domain}`, () =>
          (options.forbiddenAreas ?? []).includes(area) ||
          (zone !== undefined && (options.forbiddenZoneAreas?.[zone.domain] ?? []).includes(area))
            ? new CloudflareError({
                kind: 'forbidden',
                message:
                  'Cloudflare refused the request (HTTP 403). The API token is missing a permission.'
              })
            : undefined
        ),

      revokeAccessSessions: (email) =>
        call('revokeAccessSessions', email, () => {
          revokedSessions.push(email)
        }),

      routingRules: (zone) =>
        call('routingRules', zone.domain, () =>
          domainState(zone.domain).routingRules.map((rule) => ({
            description: `mail for ${rule.id}`,
            id: rule.id
          }))
        ),

      serviceTokens: () =>
        call('serviceTokens', '', () => [...tokens.values()], accessFailure),

      setCatchAll: (zone) =>
        call('setCatchAll', zone.domain, () => {
          domainState(zone.domain).catchAllPointsToWorker = true
        }),

      // Stores what the update sends, as Cloudflare would. Policies sent as
      // objects replace the attached ones; here they are dropped, so a test
      // sees it when an update ever sends them.
      updateAccessApplication: (application) =>
        call('updateAccessApplication', application, () => {
          const hostname = [...applications.entries()].find(
            ([, found]) => found.id === application
          )?.[0]

          if (hostname === undefined) {
            return gone()
          }

          const body = (options.applicationUpdateBody ?? applicationUpdateBody)(
            applicationRecord(hostname) ?? {}
          )

          if (Array.isArray(body['policies'])) {
            for (const policy of policiesOf(application)) {
              policies.splice(policies.indexOf(policy), 1)
            }
          }

          const fixed = new Set(['aud', 'created_at', 'id', 'policies', 'same_site_cookie_attribute'])

          applicationFields.set(
            hostname,
            Object.fromEntries(Object.entries(body).filter(([field]) => !fixed.has(field)))
          )
          cookies.set(
            hostname,
            typeof body['same_site_cookie_attribute'] === 'string'
              ? body['same_site_cookie_attribute']
              : undefined
          )
        }),

      updateAccessPolicy: (application, policy, input) =>
        call('updateAccessPolicy', `${application} ${policy}`, () => {
          const found = policies.find((candidate) => candidate.id === policy)

          if (found !== undefined) {
            found.include = input.include
            found.name = input.name
            found.serviceTokenIds = input.include.flatMap((rule) =>
              rule._tag === 'ServiceToken' ? [rule.tokenId] : []
            )
          }
        }),

      unsubscribeApplications: () =>
        call(
          'unsubscribeApplications',
          '',
          () =>
            [...applications.entries()]
              .filter(([domain]) => domain.endsWith('/u/*'))
              .map(([domain, found]) => ({ domain, id: found.id })),
          accessFailure
        ),

      verifyToken: () => call('verifyToken', '', () => options.tokenActive ?? true),

      workerExists: (name) =>
        call('workerExists', name, () => workers.has(name)),

      // A name the options give is what they say; otherwise a name of two
      // labels (acme.dev) is a zone and a longer one (mail.acme.dev) is not.
      zoneIdOf: (name) =>
        call('zoneIdOf', name, () =>
          options.domains?.[name] !== undefined || name.split('.').length === 2
            ? Option.fromNullishOr(domainState(name).zoneId)
            : Option.none()
        )
    })
  )
}
