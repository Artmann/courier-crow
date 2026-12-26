// A stateful fake of the Cloudflare API, for tests. Not shipped: the
// package's files leave out *.fake.ts.
import type { EmailAddress } from '@couriercrow/core'
import { Effect, Layer, Option } from 'effect'

import type { PermissionArea } from '../permissions'
import { appsPolicyName, deployPolicyName, peoplePolicyName } from '../product'
import {
  applicationUpdateBody,
  Cloudflare,
  CloudflareError,
  coverageOf,
  mailboxApplicationName,
  unsubscribeDomain,
  unsubscribePolicyName
} from './cloudflare-client'
import type {
  AccessApplication,
  AccessPolicy,
  AccessRule,
  AccountPlan,
  DeliveryQueue,
  DeliverySubscription,
  ServiceTokenSummary
} from './cloudflare-client'
import type { DomainSetup } from './cloudflare-state'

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
  // The queue for delivery problems. connected when not given. foreign:
  // another program reads it. unread: nothing does.
  deliveryQueue?: 'connected' | 'foreign' | 'missing' | 'unread'
  // The subscriptions that exist. When not given, a connected queue has one
  // for every domain and any other queue has none.
  deliverySubscriptions?: readonly DeliverySubscription[]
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
  const deliveryQueue = options.deliveryQueue ?? 'connected'
  const isEveryDomainSubscribed =
    deliveryQueue === 'connected' && options.deliverySubscriptions === undefined
  let subscriptions = [...(options.deliverySubscriptions ?? [])]
  let queue: DeliveryQueue | undefined =
    deliveryQueue === 'missing'
      ? undefined
      : {
          id: 'queue-courier-crow',
          reader: ({ connected: 'ours', foreign: 'other', unread: 'none' } as const)[deliveryQueue]
        }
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

      connectDeliveryQueue: (id) =>
        call('connectDeliveryQueue', id, () => {
          queue = { id, reader: 'ours' }
        }),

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

      createQueue: (name) =>
        call('createQueue', name, () => {
          queue = { id: `queue-${name}`, reader: 'none' }

          return queue.id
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

      deleteDeliverySubscription: (subscription) =>
        call('deleteDeliverySubscription', subscription, () => {
          if (!subscriptions.some((candidate) => candidate.id === subscription)) {
            return gone()
          }

          subscriptions = subscriptions.filter((candidate) => candidate.id !== subscription)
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

      deliverySubscriptions: (id) =>
        call('deliverySubscriptions', id, () =>
          isEveryDomainSubscribed
            ? [...domains.keys()].map((domain) => ({ domain, id: `subscription-${domain}` }))
            : [...subscriptions]
        ),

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

      findQueue: (name) => call('findQueue', name, () => Option.fromNullishOr(queue)),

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

      subscribeDelivery: (zone, id) =>
        call('subscribeDelivery', `${zone.domain} ${id}`, () => {
          subscriptions.push({ domain: zone.domain, id: `subscription-${zone.domain}` })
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
