import { DomainName, EmailAddress } from '@couriercrow/core'
import { Effect, Layer, Option, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { expect, test } from 'bun:test'

import { Cloudflare, CloudflareError } from './cloudflare-client'
import {
  CloudflareLive,
  isCloudflareMxHost,
  readCloudflareResponse,
  unauthorizedMessage
} from './cloudflare-live'

const zones = Schema.Array(Schema.Struct({ id: Schema.String }))
const domain = Schema.decodeUnknownSync(DomainName)('acme.dev')
const email = Schema.decodeUnknownSync(EmailAddress)

function respond(status: number, body: unknown) {
  return HttpClientResponse.fromWeb(
    HttpClientRequest.get('/zones'),
    new Response(JSON.stringify(body), {
      headers: { 'content-type': 'application/json' },
      status
    })
  )
}

function readFailure(status: number, body: unknown) {
  return Effect.runPromise(
    readCloudflareResponse(zones)(respond(status, body)).pipe(Effect.flip)
  )
}

test('decodes the result and the page count', async () => {
  expect(
    await Effect.runPromise(
      readCloudflareResponse(zones)(
        respond(200, {
          result: [{ id: 'zone-1' }],
          result_info: { total_pages: 3 },
          success: true
        })
      )
    )
  ).toEqual({ result: [{ id: 'zone-1' }], totalPages: 3 })
})

test('maps 401 to unauthorized', async () => {
  expect(await readFailure(401, {})).toEqual(
    new CloudflareError({ kind: 'unauthorized', message: unauthorizedMessage })
  )
})

test('maps an invalid token error code to unauthorized', async () => {
  expect(
    await readFailure(400, { errors: [{ code: 6003, message: 'Invalid' }] })
  ).toEqual(
    new CloudflareError({ kind: 'unauthorized', message: unauthorizedMessage })
  )
})

test('maps 403 to forbidden', async () => {
  expect(await readFailure(403, { errors: [{ message: 'no' }] })).toEqual(
    new CloudflareError({
      kind: 'forbidden',
      message:
        'Cloudflare refused the request (HTTP 403). The API token is missing a permission.'
    })
  )
})

test('maps 404 to notFound', async () => {
  expect(await readFailure(404, {})).toEqual(
    new CloudflareError({
      kind: 'notFound',
      message: 'Cloudflare could not find what was asked for (HTTP 404).'
    })
  )
})

test('maps other statuses to other and keeps the Cloudflare message', async () => {
  expect(
    await readFailure(500, { errors: [{ code: 1, message: 'Internal error' }] })
  ).toEqual(
    new CloudflareError({
      kind: 'other',
      message:
        'Cloudflare answered with HTTP 500: Internal error. Try again in a moment.'
    })
  )
})

test('prints no control characters from a Cloudflare error message', async () => {
  expect(
    (await readFailure(500, { errors: [{ message: 'bad\x1b[2J‮' }] })).message
  ).toEqual(
    'Cloudflare answered with HTTP 500: bad?[2J?. Try again in a moment.'
  )
})

test('maps a body of the wrong shape to other', async () => {
  expect(await readFailure(200, { result: 'nope' })).toEqual(
    new CloudflareError({
      kind: 'other',
      message:
        'Cloudflare answered in a format Courier Crow does not understand. Update the Courier Crow CLI and try again.'
    })
  )
})

test('recognizes Cloudflare MX hosts', () => {
  expect(
    [
      'route1.mx.cloudflare.net',
      'ROUTE2.MX.CLOUDFLARE.NET.',
      'aspmx.l.google.com'
    ].map(isCloudflareMxHost)
  ).toEqual([true, true, false])
})

interface Answer {
  body: unknown
  status?: number
}

// Runs Cloudflare calls against canned answers keyed by path. A path with
// pages answers with the page asked for.
function cloudflareWith(
  answers: Record<string, Answer | Answer[]>,
  paths: string[] = []
) {
  const client = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) => {
      const path = url.pathname.replace('/client/v4', '')
      const page = Number(url.searchParams.get('page') ?? '1')
      const found = answers[path]
      const answer =
        found === undefined
          ? { body: {}, status: 404 }
          : Array.isArray(found)
            ? (found[page - 1] ?? { body: { result: [] } })
            : found

      paths.push(`${path}?${url.searchParams.toString()}`)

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

const zone = { '/zones': { body: { result: [{ id: 'zone-1' }] } } }

function setup(layer: Layer.Layer<Cloudflare>) {
  return Effect.runPromise(
    Cloudflare.use((cloudflare) => cloudflare.domainSetup(domain)).pipe(
      Effect.provide(layer)
    )
  )
}

test('reads a domain setup', async () => {
  const layer = cloudflareWith({
    ...zone,
    '/zones/zone-1/dns_records': {
      body: {
        result: [
          { content: 'route1.mx.cloudflare.net', name: 'acme.dev', type: 'MX' },
          { content: 'aspmx.l.google.com', name: 'acme.dev', type: 'MX' },
          { content: 'mx.other.example', name: 'news.acme.dev', type: 'MX' }
        ]
      }
    },
    '/zones/zone-1/email/routing': { body: { result: { enabled: true } } },
    '/zones/zone-1/email/routing/rules': [
      { body: { result: [{}, {}], result_info: { total_pages: 2 } } },
      { body: { result: [{}], result_info: { total_pages: 2 } } }
    ],
    '/zones/zone-1/email/routing/rules/catch_all': {
      body: {
        result: { actions: [{ type: 'worker', value: ['courier-crow'] }], enabled: true }
      }
    },
    '/zones/zone-1/email/sending/subdomains': {
      body: { result: [{ enabled: true, name: 'acme.dev' }] }
    }
  })

  expect(await setup(layer)).toEqual({
    catchAllPointsToWorker: true,
    domain,
    foreignMxHosts: ['aspmx.l.google.com'],
    foreignRoutingRuleCount: 3,
    routingEnabled: true,
    sendingOnboarded: true,
    zoneId: 'zone-1'
  })
})

test('treats 404 from the routing reads as not enabled', async () => {
  expect(
    await setup(
      cloudflareWith({
        ...zone,
        '/zones/zone-1/dns_records': { body: { result: [] } },
        '/zones/zone-1/email/sending/subdomains': { body: { result: [] } }
      })
    )
  ).toEqual({
    catchAllPointsToWorker: false,
    domain,
    foreignMxHosts: [],
    foreignRoutingRuleCount: 0,
    routingEnabled: false,
    sendingOnboarded: false,
    zoneId: 'zone-1'
  })
})

test('reports a domain that is not a zone', async () => {
  expect(
    (await setup(cloudflareWith({ '/zones': { body: { result: [] } } }))).zoneId
  ).toEqual(null)
})

test('a 403 is a missing permission even with an invalid-token code', async () => {
  expect(
    await readFailure(403, { errors: [{ code: 9109, message: 'Invalid' }] })
  ).toEqual(
    new CloudflareError({
      kind: 'forbidden',
      message:
        'Cloudflare refused the request (HTTP 403). The API token is missing a permission.'
    })
  )
})

test('fails when a list never ends', async () => {
  const pages = Array.from({ length: 101 }, () => ({
    body: { result: [{ name: 'x', uuid: 'u' }], result_info: { total_pages: 500 } }
  }))

  expect(
    await Effect.runPromise(
      Cloudflare.use((cloudflare) => cloudflare.findDatabase('courier-crow')).pipe(
        Effect.flip,
        Effect.provide(cloudflareWith({ '/accounts/acct/d1/database': pages }))
      )
    )
  ).toEqual(
    new CloudflareError({
      kind: 'other',
      message:
        'Cloudflare returned more pages than expected for D1 databases. This is a bug in Courier Crow; please report it.'
    })
  )
})

test('finds a database on the second page', async () => {
  expect(
    await Effect.runPromise(
      Cloudflare.use((cloudflare) => cloudflare.findDatabase('courier-crow')).pipe(
        Effect.provide(
          cloudflareWith({
            '/accounts/acct/d1/database': [
              {
                body: {
                  result: [{ name: 'other', uuid: 'u1' }],
                  result_info: { total_pages: 2 }
                }
              },
              {
                body: {
                  result: [{ name: 'courier-crow', uuid: 'u2' }],
                  result_info: { total_pages: 2 }
                }
              }
            ]
          })
        )
      )
    )
  ).toEqual(Option.some('u2'))
})

test('keeps the account hint when the zone list answers 404', async () => {
  expect(
    await Effect.runPromise(
      Cloudflare.use((cloudflare) => cloudflare.domainSetup(domain)).pipe(
        Effect.flip,
        Effect.provide(cloudflareWith({ '/zones': { body: {}, status: 404 } }))
      )
    )
  ).toEqual(
    new CloudflareError({
      kind: 'notFound',
      message:
        'Cloudflare could not find the account (HTTP 404). Check CLOUDFLARE_ACCOUNT_ID.'
    })
  )
})

test('passes a forbidden read on', async () => {
  expect(
    await Effect.runPromise(
      Cloudflare.use((cloudflare) => cloudflare.domainSetup(domain)).pipe(
        Effect.flip,
        Effect.provide(
          cloudflareWith({
            ...zone,
            '/zones/zone-1/email/routing/rules/catch_all': { body: {}, status: 403 }
          })
        )
      )
    )
  ).toEqual(
    new CloudflareError({
      kind: 'forbidden',
      message:
        'Cloudflare refused the request (HTTP 403). The API token is missing a permission.'
    })
  )
})

function emails(layer: Layer.Layer<Cloudflare>) {
  return Effect.runPromise(
    Cloudflare.use((cloudflare) => cloudflare.accessPolicyEmails()).pipe(
      Effect.provide(layer)
    )
  )
}

test('finds the Access application by its domain and reads every page', async () => {
  const paths: string[] = []

  expect(
    await emails(
      cloudflareWith(
        {
          '/accounts/acct/access/apps': {
            body: {
              result: [
                { domain: 'other.acme.dev', id: 'app-0' },
                { domain: 'mail.acme.dev', id: 'app-1' }
              ]
            }
          },
          '/accounts/acct/access/apps/app-1/policies': [
            {
              body: {
                result: [
                  {
                    decision: 'allow',
                    include: [
                      { email: { email: 'Chris@Example.com' } },
                      { everyone: {} }
                    ],
                    name: 'Courier Crow people'
                  },
                  {
                    decision: 'deny',
                    include: [{ email: { email: 'x@example.com' } }],
                    name: 'Blocked'
                  },
                  // Added by hand in the dashboard: deploy never rewrites it,
                  // so plan must not read it either.
                  {
                    decision: 'allow',
                    include: [{ email: { email: 'contractor@example.com' } }],
                    name: 'Contractors'
                  }
                ],
                result_info: { total_pages: 2 }
              }
            },
            {
              body: {
                result: [
                  {
                    decision: 'allow',
                    include: [{ email: { email: 'sam@example.com' } }],
                    name: 'Courier Crow people'
                  }
                ],
                result_info: { total_pages: 2 }
              }
            }
          ]
        },
        paths
      )
    )
  ).toEqual([email('chris@example.com'), email('sam@example.com')])
  expect(paths[0]).toEqual(
    '/accounts/acct/access/apps?domain=mail.acme.dev&exact=true&page=1&per_page=50'
  )
})

test('has no policy emails when the Access application does not exist', async () => {
  expect(
    await emails(
      cloudflareWith({
        '/accounts/acct/access/apps': {
          body: { result: [{ domain: 'other.acme.dev', id: 'app-0' }] }
        }
      })
    )
  ).toEqual([])
})

test('blames the account id for a 404 on an account call', async () => {
  expect(
    await Effect.runPromise(
      Cloudflare.use((cloudflare) => cloudflare.accessPolicyEmails()).pipe(
        Effect.flip,
        Effect.provide(cloudflareWith({}))
      )
    )
  ).toEqual(
    new CloudflareError({
      kind: 'notFound',
      message:
        'Cloudflare could not find the account (HTTP 404). Check CLOUDFLARE_ACCOUNT_ID.'
    })
  )
})
