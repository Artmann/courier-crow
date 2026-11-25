import { DomainName } from '@couriercrow/core'
import { Effect, Layer, Option, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { expect, test } from 'bun:test'

import { Cloudflare, CloudflareError } from './cloudflare-client'
import type { Zone } from './cloudflare-client'
import { CloudflareLive } from './cloudflare-live'

const zone: Zone = { domain: Schema.decodeUnknownSync(DomainName)('acme.dev'), id: 'zone-1' }

interface Answer {
  body: unknown
  status?: number
}

// Cloudflare with canned answers by "METHOD /path". The paths asked are
// recorded with their query.
function cloudflareWith(answers: Record<string, Answer>, asked: string[] = []) {
  const client = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) => {
      const path = url.pathname.replace('/client/v4', '')
      const answer = answers[`${request.method} ${path}`] ?? { body: {}, status: 404 }
      const query = url.searchParams.toString()

      asked.push(`${request.method} ${path}${query === '' ? '' : `?${query}`}`)

      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(answer.body), {
            headers: { 'content-type': 'application/json' },
            status: answer.status ?? 200
          })
        )
      )
    })
  )

  return CloudflareLive({ accountId: 'acct', hostname: 'mail.acme.dev', token: 'secret' }).pipe(
    Layer.provide(client)
  )
}

function use<Value>(
  layer: Layer.Layer<Cloudflare>,
  run: (cloudflare: Cloudflare['Service']) => Effect.Effect<Value, CloudflareError>
) {
  return Effect.runPromise(Cloudflare.use(run).pipe(Effect.provide(layer)))
}

const forbidden = { body: { errors: [{ message: 'no' }] }, status: 403 }
const ok = (result: unknown) => ({ body: { result, success: true } })

test('verifies a user token, and an account token when the user check refuses it', async () => {
  expect(
    await Promise.all([
      use(cloudflareWith({ 'GET /user/tokens/verify': ok({ status: 'active' }) }), (cloudflare) =>
        cloudflare.verifyToken()
      ),
      use(
        cloudflareWith({
          'GET /accounts/acct/tokens/verify': ok({ status: 'active' }),
          'GET /user/tokens/verify': { body: { errors: [{ code: 1000 }] }, status: 401 }
        }),
        (cloudflare) => cloudflare.verifyToken()
      ),
      use(
        cloudflareWith({
          'GET /accounts/acct/tokens/verify': { body: {}, status: 401 },
          'GET /user/tokens/verify': { body: {}, status: 401 }
        }),
        (cloudflare) => cloudflare.verifyToken()
      ),
      use(cloudflareWith({ 'GET /user/tokens/verify': ok({ status: 'disabled' }) }), (cloudflare) =>
        cloudflare.verifyToken()
      )
    ])
  ).toEqual([true, true, false, false])
})

test('probes each area with one read', async () => {
  const asked: string[] = []
  const layer = cloudflareWith(
    {
      'GET /accounts/acct/access/apps': ok([]),
      'GET /accounts/acct/access/identity_providers': ok([]),
      'GET /accounts/acct/access/service_tokens': ok([]),
      'GET /accounts/acct/d1/database': ok([]),
      'GET /accounts/acct/r2/buckets': ok({ buckets: [] }),
      'GET /accounts/acct/workers/scripts': ok([]),
      'GET /zones/zone-1/dns_records': ok([]),
      'GET /zones/zone-1/workers/routes': ok([])
    },
    asked
  )
  const areas = [
    'databases',
    'buckets',
    'workers',
    'accessApplications',
    'accessServiceTokens',
    'accessOrganization',
    'workersRoutes',
    'dns',
    'emailRouting',
    'emailSending'
  ] as const

  // Email Routing and sending answer 404 on a zone that never used them:
  // the token reached them.
  for (const area of areas) {
    await use(layer, (cloudflare) => cloudflare.probePermission(area, zone))
  }

  expect(asked).toEqual([
    'GET /accounts/acct/d1/database?per_page=1',
    'GET /accounts/acct/r2/buckets?per_page=1',
    'GET /accounts/acct/workers/scripts',
    'GET /accounts/acct/access/apps?per_page=1',
    'GET /accounts/acct/access/service_tokens?per_page=1',
    'GET /accounts/acct/access/identity_providers',
    'GET /zones/zone-1/workers/routes',
    'GET /zones/zone-1/dns_records?per_page=1',
    'GET /zones/zone-1/email/routing/rules?per_page=1',
    'GET /zones/zone-1/email/sending/subdomains'
  ])
})

test('a forbidden probe fails as forbidden', async () => {
  const error = await Effect.runPromise(
    Cloudflare.use((cloudflare) => cloudflare.probePermission('dns', zone)).pipe(
      Effect.flip,
      Effect.provide(cloudflareWith({ 'GET /zones/zone-1/dns_records': forbidden }))
    )
  )

  expect(error.kind).toEqual('forbidden')
})

test('reads Workers Paid from the subscriptions; any other answer is unrecognised', async () => {
  const path = 'GET /accounts/acct/subscriptions'

  expect(
    await Promise.all(
      [
        ok([{ rate_plan: { id: 'workers_paid' }, state: 'Paid' }]),
        ok([{ rate_plan: { id: 'workers_paid' }, state: 'Cancelled' }, { rate_plan: { id: 'free' } }]),
        ok([]),
        ok([{ rate_plan: { id: 'free' }, state: 'Paid' }])
      ].map((answer) =>
        use(cloudflareWith({ [path]: answer }), (cloudflare) => cloudflare.accountPlan())
      )
    )
  ).toEqual(['paid', 'unrecognised', 'unrecognised', 'unrecognised'])
})

test('a plan read that is forbidden or not understood fails with its kind', async () => {
  const path = 'GET /accounts/acct/subscriptions'
  const failures = await Promise.all(
    [forbidden, ok({ not: 'a list' })].map((answer) =>
      Effect.runPromise(
        Cloudflare.use((cloudflare) => cloudflare.accountPlan()).pipe(
          Effect.flip,
          Effect.provide(cloudflareWith({ [path]: answer }))
        )
      )
    )
  )

  expect(failures.map((error) => error.kind)).toEqual(['forbidden', 'other'])
})

test('lists the types of the identity providers', async () => {
  expect(
    await use(
      cloudflareWith({
        'GET /accounts/acct/access/identity_providers': ok([
          { id: 'a', type: 'onetimepin' },
          { id: 'b', type: 'github' }
        ])
      }),
      (cloudflare) => cloudflare.identityProviderTypes()
    )
  ).toEqual(['onetimepin', 'github'])
})

test('finds a zone by its exact name', async () => {
  const asked: string[] = []
  const layer = cloudflareWith({ 'GET /zones': ok([{ id: 'zone-9', name: 'acme.dev' }]) }, asked)

  expect(await use(layer, (cloudflare) => cloudflare.zoneIdOf('acme.dev'))).toEqual(
    Option.some('zone-9')
  )
  expect(asked).toEqual(['GET /zones?account.id=acct&name=acme.dev&per_page=1'])
})
