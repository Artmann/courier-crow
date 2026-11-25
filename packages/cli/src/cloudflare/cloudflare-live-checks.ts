import { Effect, Option, Schema } from 'effect'

import type { PermissionArea } from '../permissions'
import { CloudflareError } from './cloudflare-client'
import type { CloudflareShape, Zone } from './cloudflare-client'
import { accountNotFound, segment } from './cloudflare-live-api'
import type { LiveApi } from './cloudflare-live-api'

// The reads crow doctor makes. None of them changes anything.

const tokenStatus = Schema.Struct({ status: Schema.String })
const subscription = Schema.Struct({
  rate_plan: Schema.optional(Schema.Struct({ id: Schema.optional(Schema.String) })),
  state: Schema.optional(Schema.String)
})
const zoneItem = Schema.Struct({ id: Schema.String })
const identityProvider = Schema.Struct({ type: Schema.String })

// The rate plan of Workers Paid in the account's subscriptions. Not in
// Cloudflare's API reference; it is on the spike list.
const workersPaidPlan = 'workers_paid'

// Areas whose read answers 404 when they were never used: Email Routing and
// sending on a zone, Access in an account without Zero Trust (crow doctor
// says that on its own line). The token reached them.
const notFoundIsReached = new Set<PermissionArea>([
  'accessApplications',
  'accessOrganization',
  'accessServiceTokens',
  'emailRouting',
  'emailSending'
])

const zoneAreas = new Set<PermissionArea>(['dns', 'emailRouting', 'emailSending', 'workersRoutes'])

function probePath(
  api: LiveApi,
  area: PermissionArea,
  zone: Zone | undefined
): { path: string; query: Record<string, string> } {
  const zonePath = `/zones/${segment(zone?.id ?? '')}`

  switch (area) {
    case 'accessApplications':
      return { path: `${api.account}/access/apps`, query: { per_page: '1' } }
    case 'accessOrganization':
      return { path: `${api.account}/access/identity_providers`, query: {} }
    case 'accessServiceTokens':
      return { path: `${api.account}/access/service_tokens`, query: { per_page: '1' } }
    case 'buckets':
      return { path: `${api.account}/r2/buckets`, query: { per_page: '1' } }
    case 'databases':
      return { path: `${api.account}/d1/database`, query: { per_page: '1' } }
    case 'dns':
      return { path: `${zonePath}/dns_records`, query: { per_page: '1' } }
    case 'emailRouting':
      return { path: `${zonePath}/email/routing/rules`, query: { per_page: '1' } }
    case 'emailSending':
      return { path: `${zonePath}/email/sending/subdomains`, query: {} }
    case 'workers':
      return { path: `${api.account}/workers/scripts`, query: {} }
    case 'workersRoutes':
      return { path: `${zonePath}/workers/routes`, query: {} }
  }
}

export function checkMethods(
  api: LiveApi
): Pick<
  CloudflareShape,
  | 'accountPlan'
  | 'identityProviderTypes'
  | 'probePermission'
  | 'verifyToken'
  | 'zoneIdOf'
> {
  const active = (path: string) =>
    api.get(path, tokenStatus).pipe(Effect.map((page) => page.result.status === 'active'))

  return {
    // GET /accounts/:account/subscriptions. Needs Billing Read, which the
    // token does not have to have; forbidden passes through. The documented
    // rate plan ids are zone plans, so nothing here proves Workers Free.
    accountPlan: () =>
      api.get(`${api.account}/subscriptions`, Schema.Array(subscription)).pipe(
        Effect.map((page) =>
          page.result.some(
            (item) => item.rate_plan?.id === workersPaidPlan && item.state !== 'Cancelled'
          )
            ? ('paid' as const)
            : ('unrecognised' as const)
        ),
        Effect.mapError(accountNotFound)
      ),

    // GET /accounts/:account/access/identity_providers
    identityProviderTypes: () =>
      api
        .getAll(`${api.account}/access/identity_providers`, identityProvider, 'identity providers')
        .pipe(
          Effect.map((providers) => providers.map((provider) => provider.type)),
          Effect.mapError(accountNotFound)
        ),

    probePermission: (area, zone) => {
      if (zone === undefined && zoneAreas.has(area)) {
        return Effect.fail(
          new CloudflareError({ kind: 'other', message: `Checking ${area} needs a zone.` })
        )
      }

      const { path, query } = probePath(api, area, zone)

      return api.get(path, Schema.Unknown, query).pipe(
        Effect.asVoid,
        Effect.catch((error: CloudflareError) =>
          error.kind === 'notFound' && notFoundIsReached.has(area)
            ? Effect.void
            : Effect.fail(error.kind === 'notFound' ? accountNotFound(error) : error)
        )
      )
    },

    // GET /user/tokens/verify, then GET /accounts/:account/tokens/verify for
    // a token the account owns.
    verifyToken: () =>
      active('/user/tokens/verify').pipe(
        Effect.catch((error: CloudflareError) =>
          error.kind === 'unauthorized' || error.kind === 'forbidden'
            ? active(`${api.account}/tokens/verify`)
            : Effect.fail(error)
        ),
        Effect.catch((error: CloudflareError) =>
          error.kind === 'unauthorized' ? Effect.succeed(false) : Effect.fail(error)
        )
      ),

    // GET /zones?name=<name>&account.id=<account>
    zoneIdOf: (name) =>
      api
        .get('/zones', Schema.Array(zoneItem), {
          'account.id': api.accountId,
          name,
          per_page: '1'
        })
        .pipe(
          Effect.map((page) => Option.fromNullishOr(page.result[0]?.id)),
          Effect.mapError(accountNotFound)
        )
  }
}
