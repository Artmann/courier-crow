import type { DomainName, EmailAddress } from '@couriercrow/core'
import { Context, Schema } from 'effect'
import type { Effect, Option } from 'effect'

import {
  applicationName,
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

export interface DeliveryQueue {
  id: string
  // Who reads the queue: nobody, the Courier Crow Worker or something else.
  reader: 'none' | 'other' | 'ours'
}

export interface DeliverySubscription {
  domain: string
  id: string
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
  // Makes the Worker read the queue. A queue has one reader.
  connectDeliveryQueue: (queue: string) => Effect.Effect<void, CloudflareError>
  createAccessApplication: (
    hostname: string
  ) => Effect.Effect<AccessApplication, CloudflareError>
  createAccessPolicy: (
    application: string,
    policy: AccessPolicyInput
  ) => Effect.Effect<void, CloudflareError>
  createBucket: (name: string) => Effect.Effect<void, CloudflareError>
  createDatabase: (name: string) => Effect.Effect<string, CloudflareError>
  // The id of the new queue.
  createQueue: (name: string) => Effect.Effect<string, CloudflareError>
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
  deleteDeliverySubscription: (
    subscription: string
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
  // Only the subscriptions that send to this queue.
  deliverySubscriptions: (
    queue: string
  ) => Effect.Effect<readonly DeliverySubscription[], CloudflareError>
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
  findQueue: (
    name: string
  ) => Effect.Effect<Option.Option<DeliveryQueue>, CloudflareError>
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
  // Sends the delivery problems of a domain to the queue.
  subscribeDelivery: (
    zone: Zone,
    queue: string
  ) => Effect.Effect<void, CloudflareError>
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
