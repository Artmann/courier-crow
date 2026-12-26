import { DomainName, EmailAddress } from '@couriercrow/core'
import { Effect, Layer, Option, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { expect, test } from 'bun:test'

import {
  Cloudflare,
  CloudflareError,
  writableApplicationFields
} from './cloudflare-client'
import type { Zone } from './cloudflare-client'
import { CloudflareLive, paidPlanMessage } from './cloudflare-live'

const domain = Schema.decodeUnknownSync(DomainName)('acme.dev')
const chris = Schema.decodeUnknownSync(EmailAddress)('chris@example.com')
const zone: Zone = { domain, id: 'zone-1' }

interface Sent {
  body: unknown
  method: string
  path: string
  query: string
}

interface Answer {
  body: unknown
  status?: number
}

// Cloudflare with canned answers by "METHOD /path". Every request is recorded.
function cloudflareWith(answers: Record<string, Answer>, sent: Sent[] = []) {
  const client = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) => {
      const path = url.pathname.replace('/client/v4', '')
      const answer = answers[`${request.method} ${path}`] ?? {
        body: {},
        status: 404
      }

      const body =
        request.body._tag === 'Uint8Array'
          ? new TextDecoder().decode(request.body.body)
          : undefined

      sent.push({
        body: body === undefined ? undefined : JSON.parse(body),
        method: request.method,
        path,
        query: url.searchParams.toString()
      })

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

  return CloudflareLive({
    accountId: 'acct',
    hostname: 'mail.acme.dev',
    token: 'secret'
  }).pipe(Layer.provide(client))
}

function use<Value>(
  layer: Layer.Layer<Cloudflare>,
  run: (cloudflare: Cloudflare['Service']) => Effect.Effect<Value, CloudflareError>
) {
  return Effect.runPromise(Cloudflare.use(run).pipe(Effect.provide(layer)))
}

function failure<Value>(
  layer: Layer.Layer<Cloudflare>,
  run: (cloudflare: Cloudflare['Service']) => Effect.Effect<Value, CloudflareError>
) {
  return Effect.runPromise(
    Cloudflare.use(run).pipe(Effect.flip, Effect.provide(layer))
  )
}

const forbidden = { body: { errors: [{ message: 'no' }] }, status: 403 }

test('creates a database and reads its uuid', async () => {
  const sent: Sent[] = []
  const layer = cloudflareWith(
    {
      'POST /accounts/acct/d1/database': {
        body: { result: { name: 'courier-crow', uuid: 'db-1' }, success: true }
      }
    },
    sent
  )

  expect(await use(layer, (cloudflare) => cloudflare.createDatabase('courier-crow'))).toEqual('db-1')
  expect(sent).toEqual([
    {
      body: { name: 'courier-crow' },
      method: 'POST',
      path: '/accounts/acct/d1/database',
      query: ''
    }
  ])
})

test('finds a database by exact name', async () => {
  const layer = cloudflareWith({
    'GET /accounts/acct/d1/database': {
      body: {
        result: [
          { name: 'courier-crow-old', uuid: 'db-0' },
          { name: 'courier-crow', uuid: 'db-1' }
        ]
      }
    }
  })

  expect(await use(layer, (cloudflare) => cloudflare.findDatabase('courier-crow'))).toEqual(
    Option.some('db-1')
  )
  expect(await use(layer, (cloudflare) => cloudflare.findDatabase('other'))).toEqual(
    Option.none()
  )
})

test('says what is missing when D1 is forbidden', async () => {
  const layer = cloudflareWith({ 'POST /accounts/acct/d1/database': forbidden })

  expect(await failure(layer, (cloudflare) => cloudflare.createDatabase('courier-crow'))).toEqual(
    new CloudflareError({
      kind: 'forbidden',
      message:
        'The Cloudflare API token cannot manage D1 databases in this account. Add the permission Account > D1 > Edit to the token and run deploy again.'
    })
  )
})

test('finds a bucket, and treats 404 as no bucket', async () => {
  const layer = cloudflareWith({
    'GET /accounts/acct/r2/buckets/courier-crow': {
      body: { result: { name: 'courier-crow' } }
    }
  })

  expect(await use(layer, (cloudflare) => cloudflare.findBucket('courier-crow'))).toEqual(true)
  expect(await use(layer, (cloudflare) => cloudflare.findBucket('other'))).toEqual(false)
})

test('creates a bucket and says what is missing when R2 is forbidden', async () => {
  const sent: Sent[] = []
  const created = cloudflareWith(
    { 'POST /accounts/acct/r2/buckets': { body: { result: { name: 'courier-crow' } } } },
    sent
  )

  await use(created, (cloudflare) => cloudflare.createBucket('courier-crow'))

  expect(sent[0]?.body).toEqual({ name: 'courier-crow' })
  expect(
    await failure(
      cloudflareWith({ 'POST /accounts/acct/r2/buckets': forbidden }),
      (cloudflare) => cloudflare.createBucket('courier-crow')
    )
  ).toEqual(
    new CloudflareError({
      kind: 'forbidden',
      message:
        'The Cloudflare API token cannot manage R2 buckets in this account. Add the permission Account > Workers R2 Storage > Edit to the token and run deploy again.'
    })
  )
})

test('creates a self-hosted Access application with a one month, same-site session', async () => {
  const sent: Sent[] = []
  const layer = cloudflareWith(
    {
      'POST /accounts/acct/access/apps': {
        body: { result: { aud: 'audience-1', domain: 'mail.acme.dev', id: 'app-1' } }
      }
    },
    sent
  )

  expect(
    await use(layer, (cloudflare) => cloudflare.createAccessApplication('mail.acme.dev'))
  ).toEqual({ audience: 'audience-1', id: 'app-1' })
  expect(sent[0]?.body).toEqual({
    domain: 'mail.acme.dev',
    name: 'Courier Crow',
    same_site_cookie_attribute: 'lax',
    session_duration: '720h',
    type: 'self_hosted'
  })
})

test('creates the unsubscribe application on the path, lets everyone through it, and deletes it', async () => {
  const sent: Sent[] = []
  const layer = cloudflareWith(
    {
      'DELETE /accounts/acct/access/apps/app-u': { body: { result: { id: 'app-u' } } },
      'GET /accounts/acct/access/apps/app-u': {
        body: {
          result: {
            destinations: [
              { type: 'public', uri: 'mail.acme.dev/u/*' },
              { cidr: '10.0.0.0/8', type: 'private' }
            ],
            domain: 'mail.acme.dev/u/*',
            id: 'app-u',
            self_hosted_domains: ['mail.acme.dev/u/*']
          }
        }
      },
      'POST /accounts/acct/access/apps': {
        body: { result: { aud: 'audience-u', domain: 'mail.acme.dev/u/*', id: 'app-u' } }
      },
      'POST /accounts/acct/access/apps/app-u/policies': { body: { result: { id: 'policy-u' } } }
    },
    sent
  )

  const coverage = await use(layer, (cloudflare) => cloudflare.accessApplicationCoverage('app-u'))

  // A destination that is not a public hostname is kept in a form that never
  // equals one.
  expect(coverage).toEqual(
    Option.some({
      destinations: ['mail.acme.dev/u/*', '{"cidr":"10.0.0.0/8","type":"private"}'],
      domain: 'mail.acme.dev/u/*',
      selfHostedDomains: ['mail.acme.dev/u/*']
    })
  )
  sent.length = 0

  await use(layer, (cloudflare) =>
    Effect.gen(function* () {
      const created = yield* cloudflare.createUnsubscribeApplication('mail.acme.dev')

      yield* cloudflare.createAccessPolicy(created.id, {
        decision: 'bypass',
        include: [{ _tag: 'Everyone' }],
        name: 'Courier Crow unsubscribe'
      })
      yield* cloudflare.deleteAccessApplication(created.id)
    })
  )

  expect(sent.map((request) => [request.method, request.path, request.body])).toEqual([
    [
      'POST',
      '/accounts/acct/access/apps',
      {
        app_launcher_visible: false,
        domain: 'mail.acme.dev/u/*',
        name: 'Courier Crow unsubscribe page',
        type: 'self_hosted'
      }
    ],
    [
      'POST',
      '/accounts/acct/access/apps/app-u/policies',
      { decision: 'bypass', include: [{ everyone: {} }], name: 'Courier Crow unsubscribe' }
    ],
    ['DELETE', '/accounts/acct/access/apps/app-u', undefined]
  ])
  // The create body uses only fields the API lists as writable.
  expect(
    Object.keys(sent[0]?.body as object).every((field) =>
      (writableApplicationFields as readonly string[]).includes(field)
    )
  ).toEqual(true)
})

test('finds the Access application of the hostname with its audience', async () => {
  const layer = cloudflareWith({
    'GET /accounts/acct/access/apps': {
      body: {
        result: [
          { aud: 'other', domain: 'other.acme.dev', id: 'app-0' },
          { aud: 'audience-1', domain: 'mail.acme.dev', id: 'app-1' }
        ]
      }
    }
  })

  expect(
    await use(layer, (cloudflare) => cloudflare.findAccessApplication('mail.acme.dev'))
  ).toEqual(Option.some({ audience: 'audience-1', id: 'app-1' }))
})

test('finds the unsubscribe applications by their name and path, for any hostname', async () => {
  const layer = cloudflareWith({
    'GET /accounts/acct/access/apps': {
      body: {
        result: [
          { aud: 'a', domain: 'mail.acme.dev', id: 'app-0', name: 'Courier Crow' },
          { aud: 'b', domain: 'mail.acme.dev/u/*', id: 'app-1', name: 'Courier Crow unsubscribe page' },
          { aud: 'c', domain: 'old.acme.dev/u/*', id: 'app-2', name: 'Courier Crow unsubscribe page' },
          { aud: 'd', domain: 'shop.acme.dev/u/*', id: 'app-3', name: 'Something else' }
        ]
      }
    }
  })

  expect(await use(layer, (cloudflare) => cloudflare.unsubscribeApplications())).toEqual([
    { domain: 'mail.acme.dev/u/*', id: 'app-1' },
    { domain: 'old.acme.dev/u/*', id: 'app-2' }
  ])
})

test('reads the session cookie setting of the Access application of the hostname by its id', async () => {
  const layer = cloudflareWith({
    'GET /accounts/acct/access/apps': {
      body: {
        result: [
          { aud: 'other', domain: 'other.acme.dev', id: 'app-0' },
          { aud: 'audience-1', domain: 'mail.acme.dev', id: 'app-1' },
          { aud: 'audience-2', domain: 'lax.acme.dev', id: 'app-2' },
          { aud: 'audience-3', domain: 'bare.acme.dev', id: 'app-3' }
        ]
      }
    },
    'GET /accounts/acct/access/apps/app-1': {
      body: { result: { id: 'app-1', same_site_cookie_attribute: null } }
    },
    'GET /accounts/acct/access/apps/app-2': {
      body: { result: { id: 'app-2', same_site_cookie_attribute: 'lax' } }
    },
    'GET /accounts/acct/access/apps/app-3': {
      body: { result: { id: 'app-3' } }
    }
  })
  const settings = (hostname: string) =>
    use(layer, (cloudflare) => cloudflare.accessApplicationSettings(hostname))

  expect([
    await settings('mail.acme.dev'),
    await settings('lax.acme.dev'),
    await settings('bare.acme.dev'),
    await settings('none.acme.dev')
  ]).toEqual([
    Option.some({ id: 'app-1', sameSiteCookie: Option.some(null) }),
    Option.some({ id: 'app-2', sameSiteCookie: Option.some('lax') }),
    Option.some({ id: 'app-3', sameSiteCookie: Option.none() }),
    Option.none()
  ])
})

test('sets the cookie of an Access application to Lax and sends back only the writable fields it read', async () => {
  const sent: Sent[] = []
  const writable = {
    allowed_idps: ['idp-1'],
    app_launcher_visible: false,
    auto_redirect_to_identity: true,
    cors_headers: { allow_all_origins: true },
    custom_deny_message: 'No',
    domain: 'mail.acme.dev',
    http_only_cookie_attribute: true,
    name: 'Mail (renamed by hand)',
    self_hosted_domains: ['mail.acme.dev'],
    session_duration: '24h',
    skip_interstitial: true,
    tags: ['mail'],
    type: 'self_hosted'
  }
  const stored = {
    ...writable,
    aud: 'audience-1',
    created_at: '2026-01-01T00:00:00Z',
    id: 'app-1',
    // Settings with secrets or a shape of their own are not sent back; the
    // spike checks that a PUT without them keeps them.
    mfa_config: { allowed_authenticators: ['totp'] },
    oauth_configuration: { enabled: true },
    policies: [{ decision: 'allow', id: 'policy-1', include: [], name: 'Courier Crow people' }],
    same_site_cookie_attribute: 'none',
    scim_config: { enabled: true, remote_uri: 'https://scim.example.com' },
    some_future_field: 'x',
    uid: 'app-1',
    updated_at: '2026-01-02T00:00:00Z'
  }
  const layer = cloudflareWith(
    {
      'GET /accounts/acct/access/apps/app-1': { body: { result: stored } },
      'PUT /accounts/acct/access/apps/app-1': { body: { result: stored } }
    },
    sent
  )

  await use(layer, (cloudflare) => cloudflare.updateAccessApplication('app-1'))

  expect(sent.map((request) => [request.method, request.path])).toEqual([
    ['GET', '/accounts/acct/access/apps/app-1'],
    ['PUT', '/accounts/acct/access/apps/app-1']
  ])
  // No ids, audience, timestamps, policies or fields the API does not list as
  // writable.
  expect(sent[1]?.body).toEqual({ ...writable, same_site_cookie_attribute: 'lax' })
})

test('says what is missing when Access is forbidden', async () => {
  const layer = cloudflareWith({
    'POST /accounts/acct/access/apps': forbidden
  })

  expect(
    await failure(layer, (cloudflare) => cloudflare.createAccessApplication('mail.acme.dev'))
  ).toEqual(
    new CloudflareError({
      kind: 'forbidden',
      message:
        'The Cloudflare API token cannot manage Access applications in this account. Add the permission Account > Zero Trust > Edit to the token and run deploy again.'
    })
  )
})

test('reads the team domain', async () => {
  const layer = cloudflareWith({
    'GET /accounts/acct/access/organizations': {
      body: { result: { auth_domain: 'acme.cloudflareaccess.com' } }
    }
  })

  expect(await use(layer, (cloudflare) => cloudflare.accessTeamDomain())).toEqual(
    'acme.cloudflareaccess.com'
  )
})

test('creates a service token that never expires', async () => {
  const sent: Sent[] = []
  const layer = cloudflareWith(
    {
      'POST /accounts/acct/access/service_tokens': {
        body: {
          result: { client_id: 'id.access', client_secret: 'shh', id: 'token-1' }
        }
      }
    },
    sent
  )

  expect(
    await use(layer, (cloudflare) => cloudflare.createServiceToken('Courier Crow deploy'))
  ).toEqual({ clientId: 'id.access', clientSecret: 'shh', id: 'token-1' })
  expect(sent[0]?.body).toEqual({ duration: 'forever', name: 'Courier Crow deploy' })
})

test('creates and updates policies for people and for the service token', async () => {
  const sent: Sent[] = []
  const layer = cloudflareWith(
    {
      'POST /accounts/acct/access/apps/app-1/policies': { body: { result: {} } },
      'PUT /accounts/acct/access/apps/app-1/policies/policy-1': {
        body: { result: {} }
      }
    },
    sent
  )

  await use(layer, (cloudflare) =>
    cloudflare.createAccessPolicy('app-1', {
      decision: 'allow',
      include: [{ _tag: 'Email', email: chris }],
      name: 'Courier Crow people'
    })
  )
  await use(layer, (cloudflare) =>
    cloudflare.updateAccessPolicy('app-1', 'policy-1', {
      decision: 'non_identity',
      include: [{ _tag: 'ServiceToken', tokenId: 'token-1' }],
      name: 'Courier Crow deploy'
    })
  )

  expect(sent.map(({ body, method }) => ({ body, method }))).toEqual([
    {
      body: {
        decision: 'allow',
        include: [{ email: { email: 'chris@example.com' } }],
        name: 'Courier Crow people'
      },
      method: 'POST'
    },
    {
      body: {
        decision: 'non_identity',
        include: [{ service_token: { token_id: 'token-1' } }],
        name: 'Courier Crow deploy'
      },
      method: 'PUT'
    }
  ])
})

test('lists policies with their ids', async () => {
  const layer = cloudflareWith({
    'GET /accounts/acct/access/apps/app-1/policies': {
      body: { result: [{ decision: 'allow', id: 'policy-1', name: 'Courier Crow people' }] }
    }
  })

  expect(await use(layer, (cloudflare) => cloudflare.accessPolicies('app-1'))).toEqual([
    { decision: 'allow', id: 'policy-1', name: 'Courier Crow people', serviceTokenIds: [] }
  ])
})

test('enables routing, sets and disables the catch-all rule', async () => {
  const sent: Sent[] = []
  const layer = cloudflareWith(
    {
      'POST /zones/zone-1/email/routing/dns': { body: { result: [] } },
      'PUT /zones/zone-1/email/routing/rules/catch_all': { body: { result: {} } }
    },
    sent
  )

  await use(layer, (cloudflare) => cloudflare.enableRouting(zone))
  await use(layer, (cloudflare) => cloudflare.setCatchAll(zone))
  await use(layer, (cloudflare) => cloudflare.disableCatchAll(zone))

  expect(sent.map(({ body, method, path }) => ({ body, method, path }))).toEqual([
    {
      body: {},
      method: 'POST',
      path: '/zones/zone-1/email/routing/dns'
    },
    {
      body: {
        actions: [{ type: 'worker', value: ['courier-crow'] }],
        enabled: true,
        matchers: [{ type: 'all' }],
        name: 'Courier Crow catch-all'
      },
      method: 'PUT',
      path: '/zones/zone-1/email/routing/rules/catch_all'
    },
    {
      body: {
        actions: [{ type: 'drop' }],
        enabled: false,
        matchers: [{ type: 'all' }],
        name: 'Courier Crow catch-all'
      },
      method: 'PUT',
      path: '/zones/zone-1/email/routing/rules/catch_all'
    }
  ])
})

test('onboards a sending domain', async () => {
  const sent: Sent[] = []
  const layer = cloudflareWith(
    {
      'POST /zones/zone-1/email/sending/subdomains': {
        body: { result: { enabled: true, name: 'acme.dev', tag: 't' } }
      }
    },
    sent
  )

  await use(layer, (cloudflare) => cloudflare.onboardSending(zone))

  expect(sent).toEqual([
    {
      body: { name: 'acme.dev' },
      method: 'POST',
      path: '/zones/zone-1/email/sending/subdomains',
      query: ''
    }
  ])
})

test('maps a Workers Paid answer to paidPlanRequired', async () => {
  const layer = cloudflareWith({
    'POST /zones/zone-1/email/sending/subdomains': {
      body: {
        errors: [{ code: 1, message: 'Email Sending requires the Workers Paid plan.' }]
      },
      status: 400
    }
  })

  expect(await failure(layer, (cloudflare) => cloudflare.onboardSending(zone))).toEqual(
    new CloudflareError({ kind: 'paidPlanRequired', message: paidPlanMessage })
  )
})

test('lists the other MX records and rules with their ids', async () => {
  const layer = cloudflareWith({
    'GET /zones/zone-1/dns_records': {
      body: {
        result: [
          { content: 'route1.mx.cloudflare.net', id: 'r1', name: 'acme.dev', type: 'MX' },
          {
            content: 'aspmx.l.google.com',
            id: 'r2',
            name: 'acme.dev',
            priority: 10,
            type: 'MX'
          },
          { content: 'mx.other.example', id: 'r3', name: 'news.acme.dev', type: 'MX' }
        ]
      }
    },
    'GET /zones/zone-1/email/routing/rules': {
      body: {
        result: [
          {
            actions: [{ type: 'forward', value: ['x@y.z'] }],
            id: 'rule-1',
            matchers: [{ field: 'to', type: 'literal', value: 'sales@acme.dev' }]
          },
          { id: 'rule-2' },
          { id: 'catch', matchers: [{ type: 'all' }] }
        ]
      }
    }
  })

  expect(await use(layer, (cloudflare) => cloudflare.foreignMxRecords(zone))).toEqual([
    { host: 'aspmx.l.google.com', id: 'r2', priority: 10 }
  ])
  expect(await use(layer, (cloudflare) => cloudflare.routingRules(zone))).toEqual([
    { description: 'sales@acme.dev → forward to x@y.z', id: 'rule-1' },
    { description: 'rule-2', id: 'rule-2' }
  ])
})

test('deletes a DNS record and a routing rule', async () => {
  const sent: Sent[] = []
  const layer = cloudflareWith(
    {
      'DELETE /zones/zone-1/dns_records/r2': { body: { result: { id: 'r2' } } },
      'DELETE /zones/zone-1/email/routing/rules/rule-1': {
        body: { result: null }
      }
    },
    sent
  )

  await use(layer, (cloudflare) => cloudflare.deleteDnsRecord(zone, 'r2'))
  await use(layer, (cloudflare) => cloudflare.deleteRoutingRule(zone, 'rule-1'))

  expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual([
    'DELETE /zones/zone-1/dns_records/r2',
    'DELETE /zones/zone-1/email/routing/rules/rule-1'
  ])
})

test('reads a policy that lets a service token through', async () => {
  const layer = cloudflareWith({
    'GET /accounts/acct/access/apps/app-1/policies': {
      body: {
        result: [
          {
            decision: 'non_identity',
            id: 'policy-2',
            include: [{ service_token: { token_id: 'token-1' } }],
            name: 'Courier Crow deploy'
          }
        ]
      }
    }
  })

  expect(await use(layer, (cloudflare) => cloudflare.accessPolicies('app-1'))).toEqual([
    {
      decision: 'non_identity',
      id: 'policy-2',
      name: 'Courier Crow deploy',
      serviceTokenIds: ['token-1']
    }
  ])
})

test('lists service tokens and deletes one', async () => {
  const sent: Sent[] = []
  const layer = cloudflareWith(
    {
      'DELETE /accounts/acct/access/service_tokens/token-1': {
        body: { result: { id: 'token-1' } }
      },
      'GET /accounts/acct/access/service_tokens': {
        body: {
          result: [{ client_id: 'id.access', id: 'token-1', name: 'courier-crow deploy x' }]
        }
      }
    },
    sent
  )

  expect(await use(layer, (cloudflare) => cloudflare.serviceTokens())).toEqual([
    { clientId: 'id.access', id: 'token-1', name: 'courier-crow deploy x' }
  ])
  await use(layer, (cloudflare) => cloudflare.deleteServiceToken('token-1'))
  expect(sent.at(-1)?.method).toEqual('DELETE')
})

test('deletes an Access policy', async () => {
  const sent: Sent[] = []
  const layer = cloudflareWith(
    {
      'DELETE /accounts/acct/access/apps/app-1/policies/policy-1': {
        body: { result: { id: 'policy-1' } }
      }
    },
    sent
  )

  await use(layer, (cloudflare) => cloudflare.deleteAccessPolicy('app-1', 'policy-1'))

  expect(sent.map((request) => request.method)).toEqual(['DELETE'])
})

test('says what is missing when service tokens are forbidden', async () => {
  const layer = cloudflareWith({
    'GET /accounts/acct/access/service_tokens': forbidden
  })

  expect(await failure(layer, (cloudflare) => cloudflare.serviceTokens())).toEqual(
    new CloudflareError({
      kind: 'forbidden',
      message:
        'The Cloudflare API token cannot manage Access service tokens in this account. Add the permission Account > Zero Trust > Edit to the token and run deploy again.'
    })
  )
})

test('says what is missing when the Access organization cannot be read', async () => {
  const layer = cloudflareWith({
    'GET /accounts/acct/access/organizations': forbidden
  })

  expect(await failure(layer, (cloudflare) => cloudflare.accessTeamDomain())).toEqual(
    new CloudflareError({
      kind: 'forbidden',
      message:
        'The Cloudflare API token cannot read the Access organization. Add the permission Account > Zero Trust > Edit to the token and run deploy again.'
    })
  )
})

test('ends the open Access sessions of a person', async () => {
  const sent: Sent[] = []
  const layer = cloudflareWith(
    {
      'POST /accounts/acct/access/organizations/revoke_user': {
        body: { result: true }
      }
    },
    sent
  )

  await use(layer, (cloudflare) => cloudflare.revokeAccessSessions('old@example.com'))

  expect(sent[0]?.body).toEqual({ email: 'old@example.com' })
})

test('checks whether a Worker exists', async () => {
  const layer = cloudflareWith({
    'GET /accounts/acct/workers/scripts/courier-crow/settings': {
      body: { result: {} }
    }
  })

  expect(await use(layer, (cloudflare) => cloudflare.workerExists('courier-crow'))).toEqual(true)
  expect(await use(layer, (cloudflare) => cloudflare.workerExists('other'))).toEqual(false)
  expect(
    await failure(
      cloudflareWith({
        'GET /accounts/acct/workers/scripts/courier-crow/settings': forbidden
      }),
      (cloudflare) => cloudflare.workerExists('courier-crow')
    )
  ).toEqual(
    new CloudflareError({
      kind: 'forbidden',
      message:
        'The Cloudflare API token cannot manage Workers in this account. Add the permission Account > Workers Scripts > Edit to the token and run deploy again.'
    })
  )
})

test('encodes ids that go into a path', async () => {
  const sent: Sent[] = []
  const layer = cloudflareWith(
    { 'DELETE /zones/zone-1/dns_records/a%2Fb': { body: { result: null } } },
    sent
  )

  await use(layer, (cloudflare) => cloudflare.deleteDnsRecord(zone, 'a/b'))

  expect(sent[0]?.path).toEqual('/zones/zone-1/dns_records/a%2Fb')
})

test('treats an already onboarded sending domain as alreadyExists', async () => {
  const layer = cloudflareWith({
    'POST /zones/zone-1/email/sending/subdomains': {
      body: { errors: [{ code: 1, message: 'Subdomain already exists.' }] },
      status: 409
    }
  })

  expect(await failure(layer, (cloudflare) => cloudflare.onboardSending(zone))).toEqual(
    new CloudflareError({ kind: 'alreadyExists', message: 'Subdomain already exists.' })
  )
})

test('does not read a Workers Paid text outside the sending call', async () => {
  const layer = cloudflareWith({
    'POST /accounts/acct/d1/database': {
      body: { errors: [{ code: 1, message: 'Needs the Workers Paid plan.' }] },
      status: 400
    }
  })

  expect((await failure(layer, (cloudflare) => cloudflare.createDatabase('courier-crow'))).kind).toEqual(
    'other'
  )
})

test('maps an answer of the wrong shape to other', async () => {
  const layer = cloudflareWith({
    'POST /accounts/acct/d1/database': { body: { result: { id: 'no-uuid' } } }
  })

  expect(await failure(layer, (cloudflare) => cloudflare.createDatabase('courier-crow'))).toEqual(
    new CloudflareError({
      kind: 'other',
      message:
        'Cloudflare answered in a format Courier Crow does not understand. Update the Courier Crow CLI and try again.'
    })
  )
})

test('finds the queue by its exact name and says who reads it', async () => {
  const path = 'GET /accounts/acct/queues'
  const sent: Sent[] = []
  const queue = (consumers: unknown) => ({
    body: {
      result: [
        { consumers: [], queue_id: 'queue-0', queue_name: 'courier-crow-old' },
        { consumers, queue_id: 'queue-1', queue_name: 'courier-crow' }
      ]
    }
  })
  const find = (answer: Answer, name = 'courier-crow') =>
    use(cloudflareWith({ [path]: answer }, sent), (cloudflare) => cloudflare.findQueue(name))

  expect(
    await Promise.all([
      find(queue([])),
      find(queue([{ script: 'courier-crow', type: 'worker' }])),
      find(queue([{ script: 'other', type: 'worker' }])),
      find(queue([{ type: 'http_pull' }])),
      find(queue([]), 'courier')
    ])
  ).toEqual([
    Option.some({ id: 'queue-1', reader: 'none' }),
    Option.some({ id: 'queue-1', reader: 'ours' }),
    Option.some({ id: 'queue-1', reader: 'other' }),
    Option.some({ id: 'queue-1', reader: 'other' }),
    Option.none()
  ])
  expect(sent[0]).toEqual({
    body: undefined,
    method: 'GET',
    path: '/accounts/acct/queues',
    query: 'name=courier-crow&page=1&per_page=50'
  })
})

test('creates the queue, connects the Worker and subscribes a domain', async () => {
  const sent: Sent[] = []
  const layer = cloudflareWith(
    {
      'DELETE /accounts/acct/event_subscriptions/subscriptions/subscription-1': {
        body: { result: {} }
      },
      'POST /accounts/acct/event_subscriptions/subscriptions': { body: { result: {} } },
      'POST /accounts/acct/queues': { body: { result: { queue_id: 'queue-1' } } },
      'POST /accounts/acct/queues/queue-1/consumers': { body: { result: {} } }
    },
    sent
  )

  expect(await use(layer, (cloudflare) => cloudflare.createQueue('courier-crow'))).toEqual('queue-1')
  await use(layer, (cloudflare) => cloudflare.connectDeliveryQueue('queue-1'))
  await use(layer, (cloudflare) => cloudflare.subscribeDelivery(zone, 'queue-1'))
  await use(layer, (cloudflare) => cloudflare.deleteDeliverySubscription('subscription-1'))

  expect(sent).toEqual([
    {
      body: { queue_name: 'courier-crow' },
      method: 'POST',
      path: '/accounts/acct/queues',
      query: ''
    },
    {
      body: {
        script_name: 'courier-crow',
        settings: { batch_size: 10, max_retries: 10, max_wait_time_ms: 5000, retry_delay: 300 },
        type: 'worker'
      },
      method: 'POST',
      path: '/accounts/acct/queues/queue-1/consumers',
      query: ''
    },
    {
      body: {
        destination: { queue_id: 'queue-1', type: 'queues.queue' },
        enabled: true,
        events: ['message.bounced', 'message.complained', 'message.failed', 'message.rejected'],
        name: 'courier-crow acme.dev',
        source: { domain: 'acme.dev', type: 'email.sending', zone_id: 'zone-1' }
      },
      method: 'POST',
      path: '/accounts/acct/event_subscriptions/subscriptions',
      query: ''
    },
    {
      body: undefined,
      method: 'DELETE',
      path: '/accounts/acct/event_subscriptions/subscriptions/subscription-1',
      query: ''
    }
  ])
})

test('lists only the sending subscriptions of this queue', async () => {
  const layer = cloudflareWith({
    'GET /accounts/acct/event_subscriptions/subscriptions': {
      body: {
        result: [
          {
            destination: { queue_id: 'queue-1', type: 'queues.queue' },
            id: 'subscription-1',
            source: { domain: 'acme.dev', type: 'email.sending', zone_id: 'zone-1' }
          },
          {
            destination: { queue_id: 'queue-2', type: 'queues.queue' },
            id: 'subscription-2',
            source: { domain: 'acme.dev', type: 'email.sending', zone_id: 'zone-1' }
          },
          {
            destination: { queue_id: 'queue-1', type: 'queues.queue' },
            id: 'subscription-3',
            source: { type: 'r2' }
          }
        ]
      }
    }
  })

  expect(await use(layer, (cloudflare) => cloudflare.deliverySubscriptions('queue-1'))).toEqual([
    { domain: 'acme.dev', id: 'subscription-1' }
  ])
})
