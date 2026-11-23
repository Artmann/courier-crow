import type { DomainName, EmailAddress } from '@mailbox/core'
import { Context, Effect, Layer, Option, Schema } from 'effect'

import type { DomainSetup } from './cloudflare-state'

// forbidden: the token is valid but lacks a permission (HTTP 403).
// unauthorized: Cloudflare does not accept the token at all (HTTP 401 or an
// invalid-token error code).
// paidPlanRequired: Cloudflare says the feature needs the Workers Paid plan.
export class CloudflareError extends Schema.TaggedError<CloudflareError>()(
  'CloudflareError',
  {
    kind: Schema.Literals([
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

export interface AccessPolicy {
  decision: string
  id: string
  name: string
}

export type AccessRule =
  | { _tag: 'Email'; email: EmailAddress }
  | { _tag: 'ServiceToken'; tokenId: string }

export interface AccessPolicyInput {
  decision: 'allow' | 'non_identity'
  include: readonly AccessRule[]
  name: string
}

export interface ServiceToken {
  clientId: string
  // Cloudflare shows the secret only once, when the token is created.
  clientSecret: string
  id: string
}

interface CloudflareShape {
  // Empty when the Access application does not exist yet.
  accessPolicyEmails: () => Effect.Effect<
    readonly EmailAddress[],
    CloudflareError
  >
  accessPolicies: (
    application: string
  ) => Effect.Effect<readonly AccessPolicy[], CloudflareError>
  accessTeamDomain: () => Effect.Effect<string, CloudflareError>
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
  deleteDnsRecord: (
    zone: Zone,
    record: string
  ) => Effect.Effect<void, CloudflareError>
  deleteRoutingRule: (
    zone: Zone,
    rule: string
  ) => Effect.Effect<void, CloudflareError>
  disableCatchAll: (zone: Zone) => Effect.Effect<void, CloudflareError>
  domainSetup: (
    domain: DomainName
  ) => Effect.Effect<DomainSetup, CloudflareError>
  enableRouting: (zone: Zone) => Effect.Effect<void, CloudflareError>
  findAccessApplication: (
    hostname: string
  ) => Effect.Effect<Option.Option<AccessApplication>, CloudflareError>
  // The id of the database, when there is one with that name.
  findDatabase: (
    name: string
  ) => Effect.Effect<Option.Option<string>, CloudflareError>
  findBucket: (name: string) => Effect.Effect<boolean, CloudflareError>
  // MX records at the apex that Cloudflare Email Routing does not own.
  foreignMxRecords: (
    zone: Zone
  ) => Effect.Effect<
    readonly { content: string; id: string }[],
    CloudflareError
  >
  // Email Routing rules, not counting the catch-all rule.
  routingRules: (
    zone: Zone
  ) => Effect.Effect<readonly { id: string }[], CloudflareError>
  onboardSending: (zone: Zone) => Effect.Effect<void, CloudflareError>
  setCatchAll: (zone: Zone) => Effect.Effect<void, CloudflareError>
  updateAccessPolicy: (
    application: string,
    policy: string,
    input: AccessPolicyInput
  ) => Effect.Effect<void, CloudflareError>
}

export class Cloudflare extends Context.Service<Cloudflare, CloudflareShape>()(
  'Cloudflare'
) {}

// The name of the Worker that deploy creates.
export const workerName = 'mailbox'

export interface CloudflareFakeOptions {
  // Fails only the Access calls that read.
  accessFailure?: CloudflareError
  accessPolicyEmails?: readonly EmailAddress[]
  // An Access application that exists already, by hostname.
  accessApplications?: Readonly<Record<string, AccessApplication>>
  // Names of buckets and databases that exist already.
  buckets?: readonly string[]
  databases?: readonly string[]
  domains?: Readonly<Record<string, Partial<Omit<DomainSetup, 'domain'>>>>
  // Fails every call.
  failure?: CloudflareError
  // Fails one method, by its name.
  failures?: Readonly<Record<string, CloudflareError>>
  teamDomain?: string
}

interface FakeDomain {
  catchAllPointsToWorker: boolean
  mxRecords: { content: string; id: string }[]
  routingEnabled: boolean
  routingRules: { id: string }[]
  sendingOnboarded: boolean
  zoneId: string | null
}

interface FakePolicy extends AccessPolicy {
  include: readonly AccessRule[]
}

// A zone that exists and has nothing set up, unless the options say otherwise.
// Writes change what the reads answer, so a second plan sees what was applied.
// Every call is added to `calls` in the order it happens.
export function CloudflareFake(
  options: CloudflareFakeOptions = {},
  calls: string[] = []
): Layer.Layer<Cloudflare> {
  const databases = new Map<string, string>(
    (options.databases ?? []).map((name) => [name, `database-${name}`])
  )
  const buckets = new Set<string>(options.buckets ?? [])
  const applications = new Map<string, AccessApplication>(
    Object.entries(options.accessApplications ?? {})
  )
  const policies: FakePolicy[] = (options.accessPolicyEmails ?? []).length === 0
    ? []
    : [
        {
          decision: 'allow',
          id: 'policy-seed',
          include: (options.accessPolicyEmails ?? []).map((email) => ({
            _tag: 'Email' as const,
            email
          })),
          name: 'Mailbox people'
        }
      ]
  const domains = new Map<string, FakeDomain>()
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
      mxRecords: (given?.foreignMxHosts ?? []).map((content, index) => ({
        content,
        id: `mx-${domain}-${index}`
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

  // Records the call, then fails or runs the change.
  const call = <Value>(
    method: string,
    detail: string,
    run: () => Value,
    failure: CloudflareError | undefined = options.failure
  ): Effect.Effect<Value, CloudflareError> =>
    Effect.suspend(() => {
      calls.push(detail === '' ? method : `${method} ${detail}`)

      const failed = failure ?? options.failures?.[method]

      return failed === undefined
        ? Effect.sync(run)
        : Effect.fail(failed)
    })

  return Layer.succeed(
    Cloudflare,
    Cloudflare.of({
      accessPolicies: (application) =>
        call(
          'accessPolicies',
          application,
          () =>
            policies.map(({ decision, id, name }) => ({ decision, id, name })),
          options.failure ?? options.accessFailure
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
          options.failure ?? options.accessFailure
        ),

      accessTeamDomain: () =>
        call(
          'accessTeamDomain',
          '',
          () => options.teamDomain ?? 'acme.cloudflareaccess.com',
          options.failure ?? options.accessFailure
        ),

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
            decision: policy.decision,
            id: nextId('policy'),
            include: policy.include,
            name: policy.name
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

          return {
            clientId: `client-${id}`,
            clientSecret: `secret-${id}`,
            id
          }
        }),

      deleteDnsRecord: (zone, record) =>
        call('deleteDnsRecord', `${zone.domain} ${record}`, () => {
          const state = domainState(zone.domain)

          state.mxRecords = state.mxRecords.filter(
            (candidate) => candidate.id !== record
          )
        }),

      deleteRoutingRule: (zone, rule) =>
        call('deleteRoutingRule', `${zone.domain} ${rule}`, () => {
          const state = domainState(zone.domain)

          state.routingRules = state.routingRules.filter(
            (candidate) => candidate.id !== rule
          )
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
            foreignMxHosts: state.mxRecords.map((record) => record.content),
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
          options.failure ?? options.accessFailure
        ),

      findBucket: (name) =>
        call('findBucket', name, () => buckets.has(name)),

      findDatabase: (name) =>
        call('findDatabase', name, () =>
          Option.fromNullishOr(databases.get(name))
        ),

      foreignMxRecords: (zone) =>
        call('foreignMxRecords', zone.domain, () => [
          ...domainState(zone.domain).mxRecords
        ]),

      onboardSending: (zone) =>
        call('onboardSending', zone.domain, () => {
          domainState(zone.domain).sendingOnboarded = true
        }),

      routingRules: (zone) =>
        call('routingRules', zone.domain, () => [
          ...domainState(zone.domain).routingRules
        ]),

      setCatchAll: (zone) =>
        call('setCatchAll', zone.domain, () => {
          domainState(zone.domain).catchAllPointsToWorker = true
        }),

      updateAccessPolicy: (application, policy, input) =>
        call('updateAccessPolicy', `${application} ${policy}`, () => {
          const found = policies.find((candidate) => candidate.id === policy)

          if (found !== undefined) {
            found.include = input.include
            found.name = input.name
          }
        })
    })
  )
}
