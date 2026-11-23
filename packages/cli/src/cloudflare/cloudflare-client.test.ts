import { DomainName, EmailAddress } from '@mailbox/core'
import { Effect, Layer, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { expect, test } from 'bun:test'

import {
  Cloudflare,
  CloudflareError,
  CloudflareLive,
  isCloudflareMxHost,
  readCloudflareResponse
} from './cloudflare-client'

const zones = Schema.Array(Schema.Struct({ id: Schema.String }))

function respond(status: number, body: unknown) {
  return HttpClientResponse.fromWeb(
    HttpClientRequest.get('/zones'),
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      headers: { 'content-type': 'application/json' },
      status
    })
  )
}

function read(status: number, body: unknown) {
  return Effect.runPromise(
    readCloudflareResponse(zones)(respond(status, body)).pipe(Effect.flip, Effect.catch(() => Effect.succeed(undefined)))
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

test('maps 401 and 403 to forbidden', async () => {
  const expected = (status: number) =>
    new CloudflareError({
      kind: 'forbidden',
      message: `Cloudflare refused the request (HTTP ${status}). Check that CLOUDFLARE_API_TOKEN is valid and has the permissions it needs.`
    })

  expect(await read(403, { errors: [{ message: 'no' }] })).toEqual(expected(403))
  expect(await read(401, {})).toEqual(expected(401))
})

test('maps 404 to notFound', async () => {
  expect(await read(404, {})).toEqual(
    new CloudflareError({
      kind: 'notFound',
      message:
        'Cloudflare could not find what was asked for (HTTP 404). Check CLOUDFLARE_ACCOUNT_ID.'
    })
  )
})

test('maps other statuses to other and keeps the Cloudflare message', async () => {
  expect(
    await read(500, { errors: [{ code: 1, message: 'Internal error' }] })
  ).toEqual(
    new CloudflareError({
      kind: 'other',
      message:
        'Cloudflare answered with HTTP 500: Internal error. Try again in a moment.'
    })
  )
})

test('maps a body of the wrong shape to other', async () => {
  expect(await read(200, { result: 'nope' })).toEqual(
    new CloudflareError({
      kind: 'other',
      message:
        'Cloudflare answered in a format Mailbox does not understand. Update the mailbox CLI and try again.'
    })
  )
})

test('recognizes Cloudflare MX hosts', () => {
  expect(
    ['route1.mx.cloudflare.net', 'ROUTE2.MX.CLOUDFLARE.NET.', 'aspmx.l.google.com'].map(
      isCloudflareMxHost
    )
  ).toEqual([true, true, false])
})

test('reads a domain setup with one call per fact', async () => {
  const paths: string[] = []
  const chris = Schema.decodeUnknownSync(EmailAddress)('chris@example.com')

  const answers: Record<string, unknown> = {
    '/accounts/acct/access/apps': { result: [{ id: 'app-1' }] },
    '/accounts/acct/access/apps/app-1/policies': {
      result: [
        {
          decision: 'allow',
          include: [{ email: { email: 'Chris@Example.com' } }, { everyone: {} }]
        }
      ]
    },
    '/zones': { result: [{ id: 'zone-1' }] },
    '/zones/zone-1/dns_records': {
      result: [
        { content: 'route1.mx.cloudflare.net', type: 'MX' },
        { content: 'aspmx.l.google.com', type: 'MX' }
      ]
    },
    '/zones/zone-1/email/routing': { result: { enabled: true } },
    '/zones/zone-1/email/routing/rules': {
      result: [{}, {}],
      result_info: { total_pages: 1 }
    },
    '/zones/zone-1/email/routing/rules/catch_all': {
      result: { actions: [{ type: 'worker', value: ['mailbox'] }], enabled: true }
    },
    '/zones/zone-1/email/sending/subdomains': {
      result: [{ enabled: true, name: 'acme.dev' }]
    }
  }

  const fakeClient = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) => {
      paths.push(url.pathname.replace('/client/v4', ''))

      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify(answers[url.pathname.replace('/client/v4', '')] ?? {}),
            { headers: { 'content-type': 'application/json' } }
          )
        )
      )
    })
  )

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const cloudflare = yield* Cloudflare

      return {
        emails: yield* cloudflare.accessPolicyEmails(),
        setup: yield* cloudflare.domainSetup(
          Schema.decodeUnknownSync(DomainName)('acme.dev')
        )
      }
    }).pipe(
      Effect.provide(
        CloudflareLive({ accountId: 'acct', token: 'secret' }).pipe(
          Layer.provide(fakeClient)
        )
      )
    )
  )

  expect(result).toEqual({
    emails: [chris],
    setup: {
      catchAllPointsToWorker: true,
      domain: 'acme.dev',
      foreignMxHosts: ['aspmx.l.google.com'],
      foreignRoutingRuleCount: 2,
      routingEnabled: true,
      sendingOnboarded: true,
      zoneId: 'zone-1'
    }
  } as never)
  expect(paths.length).toEqual(8)
})
