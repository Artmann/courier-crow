import { Effect, Layer, Option } from 'effect'
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http'
import type { HttpClientRequest } from 'effect/http'
import { expect, test } from 'bun:test'

import { MailboxApi, MailboxApiError, MailboxApiLive } from './mailbox-api'

type Answer = (request: HttpClientRequest.HttpClientRequest) => Response | 'unreachable'

function api(
  answer: Answer,
  credentials = Option.some({ clientId: 'id', clientSecret: 'secret' })
) {
  const requests: { headers: Record<string, string>; method: string; url: string }[] = []

  const client = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) => {
      requests.push({
        headers: {
          accept: request.headers['accept'] ?? '',
          'cf-access-client-id': request.headers['cf-access-client-id'] ?? '',
          'cf-access-client-secret':
            request.headers['cf-access-client-secret'] ?? ''
        },
        method: request.method,
        url: url.toString()
      })

      const response = answer(request)

      return response === 'unreachable'
        ? Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request })
            })
          )
        : Effect.succeed(HttpClientResponse.fromWeb(request, response))
    })
  )

  return {
    layer: MailboxApiLive({ credentials, hostname: 'mail.acme.dev' }).pipe(
      Layer.provide(client)
    ),
    requests
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
    status
  })
}

function run<Value>(
  layer: Layer.Layer<MailboxApi>,
  use: (api: MailboxApi['Service']) => Effect.Effect<Value, MailboxApiError>
) {
  return Effect.runPromise(
    Effect.gen(function* () {
      return yield* use(yield* MailboxApi)
    }).pipe(Effect.provide(layer))
  )
}

test('reads the version with the service token headers', async () => {
  const { layer, requests } = api(() => json(200, { version: '1.2.3' }))

  expect(await run(layer, (service) => service.version())).toEqual(
    Option.some('1.2.3')
  )
  expect(requests).toEqual([
    {
      headers: {
        accept: 'application/json',
        'cf-access-client-id': 'id',
        'cf-access-client-secret': 'secret'
      },
      method: 'GET',
      url: 'https://mail.acme.dev/api/admin/version'
    }
  ])
})

test('treats an unreachable host as not deployed', async () => {
  const { layer } = api(() => 'unreachable')

  expect(await run(layer, (service) => service.version())).toEqual(
    Option.none()
  )
  expect(await run(layer, (service) => service.currentState())).toEqual(
    Option.none()
  )
})

test('treats a response that is not JSON as not deployed', async () => {
  const { layer } = api(
    () =>
      new Response('<html>error code: 1016</html>', {
        headers: { 'content-type': 'text/html' },
        status: 530
      })
  )

  expect(await run(layer, (service) => service.version())).toEqual(
    Option.none()
  )
})

test('treats missing credentials as not deployed without a request', async () => {
  const { layer, requests } = api(() => json(200, { version: '1' }), Option.none())

  expect(await run(layer, (service) => service.version())).toEqual(
    Option.none()
  )
  expect(requests).toEqual([])
})

test('maps an error body to a MailboxApiError', async () => {
  const { layer } = api(() => json(403, { message: 'Not allowed.' }))

  expect(
    await Effect.runPromise(
      MailboxApi.use((service) => service.version()).pipe(
        Effect.flip,
        Effect.provide(layer)
      )
    )
  ).toEqual(new MailboxApiError({ message: 'Not allowed.' }))
})

test('maps a state of the wrong shape to a MailboxApiError', async () => {
  const { layer } = api(() => json(200, { domains: 'x' }))

  expect(
    (
      await Effect.runPromise(
        MailboxApi.use((service) => service.currentState()).pipe(
          Effect.flip,
          Effect.provide(layer)
        )
      )
    )._tag
  ).toEqual('MailboxApiError')
})

test('posts changes and accepts an empty answer', async () => {
  const { layer, requests } = api(() => new Response(null, { status: 204 }))

  await run(layer, (service) =>
    service.applyChanges([
      { _tag: 'AddDomain', domain: 'acme.dev' as never }
    ])
  )

  expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
    'POST https://mail.acme.dev/api/admin/changes'
  ])
})

test('fails a write when the app is not reachable', async () => {
  const { layer } = api(() => 'unreachable')

  expect(
    await Effect.runPromise(
      MailboxApi.use((service) => service.applyChanges([])).pipe(
        Effect.flip,
        Effect.provide(layer)
      )
    )
  ).toEqual(
    new MailboxApiError({
      message:
        'The mailbox app is not reachable at mail.acme.dev. Run deploy first.'
    })
  )
})

test('purges a mailbox', async () => {
  const { layer, requests } = api(() => json(200, { deletedMessages: 4 }))

  expect(
    await run(layer, (service) => service.purgeMailbox('hello@acme.dev' as never))
  ).toEqual({ deletedMessages: 4 })
  expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
    'DELETE https://mail.acme.dev/api/admin/mailboxes/hello%40acme.dev'
  ])
})
