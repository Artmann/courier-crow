import { DomainName, EmailAddress, planChanges } from '@couriercrow/core'
import type { CurrentState } from '@couriercrow/core'
import { Effect, Fiber, Layer, Option, Schema } from 'effect'
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'
import { expect, test } from 'bun:test'

import {
  ciCredentialsMessage,
  MailboxApi,
  MailboxApiError,
  MailboxApiLive,
  readMailboxApiResponse
} from './mailbox-api'
import { MailboxApiFake } from './mailbox-api.fake'
import type { MailboxApiFakeCalls } from './mailbox-api.fake'

type Answer = Response | { cause: unknown } | 'never'

const credentials = Option.some({ clientId: 'id', clientSecret: 'secret' })

function api(
  answer: (request: HttpClientRequest.HttpClientRequest) => Answer,
  settings = credentials
) {
  const requests: {
    headers: Record<string, string>
    method: string
    url: string
  }[] = []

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

      const result = answer(request)

      if (result === 'never') {
        return Effect.never
      }

      return result instanceof Response
        ? Effect.succeed(HttpClientResponse.fromWeb(request, result))
        : Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                cause: result.cause,
                request
              })
            })
          )
    })
  )

  return {
    layer: MailboxApiLive({ credentials: settings, hostname: 'mail.acme.dev' }).pipe(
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

function html(status: number, headers: Record<string, string> = {}): Response {
  return new Response('<html>page</html>', {
    headers: { 'content-type': 'text/html', ...headers },
    status
  })
}

function codeError(code: string, message: string) {
  return { cause: Object.assign(new Error(message), { code }) }
}

function succeeds<Value>(
  layer: Layer.Layer<MailboxApi>,
  use: (service: MailboxApi['Service']) => Effect.Effect<Value, MailboxApiError>
) {
  return Effect.runPromise(MailboxApi.use(use).pipe(Effect.provide(layer)))
}

function fails<Value>(
  layer: Layer.Layer<MailboxApi>,
  use: (service: MailboxApi['Service']) => Effect.Effect<Value, MailboxApiError>
) {
  return Effect.runPromise(
    MailboxApi.use(use).pipe(Effect.flip, Effect.provide(layer))
  )
}

const rejected = new MailboxApiError({
  message:
    'The Courier Crow app at mail.acme.dev rejected the deploy credentials. Delete .courier-crow/credentials.json and run deploy again to create new ones.'
})

function notAnswering(status: number) {
  return new MailboxApiError({
    message: `The Courier Crow app at mail.acme.dev is not answering correctly (status ${status}). Try again in a minute.`
  })
}

test('reads the version with the service token headers', async () => {
  const { layer, requests } = api(() => json(200, { version: '1.2.3' }))

  expect(await succeeds(layer, (service) => service.version())).toEqual(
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

test('reads whether the app has the series key from the state', async () => {
  const state = {
    apps: [],
    domains: [],
    hasSeriesProviderKey: true,
    mailboxes: [],
    people: [],
    seriesProvider: 'resend'
  }
  const { layer, requests } = api(() => json(200, state))

  expect(await succeeds(layer, (service) => service.hasSeriesProviderKey())).toEqual(
    Option.some(true)
  )
  expect(requests.map((request) => request.url)).toEqual([
    'https://mail.acme.dev/api/admin/state'
  ])
})

test('treats a hostname that does not resolve as not deployed', async () => {
  const { layer } = api(() =>
    codeError('ENOTFOUND', 'getaddrinfo ENOTFOUND mail.acme.dev')
  )

  expect(await succeeds(layer, (service) => service.version())).toEqual(
    Option.none()
  )
  expect(await succeeds(layer, (service) => service.currentState())).toEqual(
    Option.none()
  )
})

test('treats a refused connection as not deployed', async () => {
  const { layer } = api(() =>
    codeError('ConnectionRefused', 'Unable to connect.')
  )

  expect(await succeeds(layer, (service) => service.version())).toEqual(
    Option.none()
  )
})

test('treats missing credentials as not deployed without a request', async () => {
  const { layer, requests } = api(
    () => json(200, { version: '1' }),
    Option.none()
  )

  expect(await succeeds(layer, (service) => service.version())).toEqual(
    Option.none()
  )
  expect(requests).toEqual([])
})

test('reports a redirect to the Access login as rejected credentials', async () => {
  const { layer } = api(() =>
    html(302, { location: 'https://acme.cloudflareaccess.com/login' })
  )

  expect(await fails(layer, (service) => service.version())).toEqual(rejected)
})

test('reports a 401 or 403 that is not our JSON as rejected credentials', async () => {
  expect(
    await fails(api(() => html(403)).layer, (service) => service.currentState())
  ).toEqual(rejected)
  expect(
    await fails(api(() => html(401)).layer, (service) => service.version())
  ).toEqual(rejected)
})

test('says to fix the CI secrets when rejected credentials came from the environment', async () => {
  const response = await Effect.runPromise(
    readMailboxApiResponse(Schema.Unknown, 'mail.acme.dev', true)(
      HttpClientResponse.fromWeb(HttpClientRequest.get('https://mail.acme.dev/api/admin/version'), html(403))
    ).pipe(Effect.flip)
  )

  expect(response).toEqual(new MailboxApiError({ message: ciCredentialsMessage }))
})

test('reports a 5xx page as the app not answering correctly', async () => {
  expect(
    await fails(api(() => html(502)).layer, (service) => service.version())
  ).toEqual(notAnswering(502))
  expect(
    await fails(
      api(() => new Response('oops', { status: 500 })).layer,
      (service) => service.currentState()
    )
  ).toEqual(notAnswering(500))
})

test('reports a non-JSON body with another status as not answering correctly', async () => {
  expect(
    await fails(api(() => html(404)).layer, (service) => service.version())
  ).toEqual(notAnswering(404))
  expect(
    await fails(api(() => html(200)).layer, (service) => service.version())
  ).toEqual(notAnswering(200))
})

test('reports a JSON 5xx without a message as not answering correctly', async () => {
  expect(
    await fails(api(() => json(500, {})).layer, (service) => service.version())
  ).toEqual(notAnswering(500))
})

test('reports another transport error with its reason', async () => {
  expect(
    await fails(
      api(() => codeError('ECONNRESET', 'socket hang up')).layer,
      (service) => service.version()
    )
  ).toEqual(
    new MailboxApiError({
      message:
        'Could not reach the Courier Crow app at mail.acme.dev: socket hang up. Check your connection and try again.'
    })
  )
})

test('reports a timeout as unreachable, not as not deployed', async () => {
  const { layer } = api(() => 'never')

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        MailboxApi.use((service) => service.version()).pipe(Effect.flip)
      )

      yield* TestClock.adjust('31 seconds')

      return yield* Fiber.join(fiber)
    }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer()))
  )

  expect(result).toEqual(
    new MailboxApiError({
      message:
        'Could not reach the Courier Crow app at mail.acme.dev: no answer within 30 seconds. Check your connection and try again.'
    })
  )
})

test('passes our own JSON error message through', async () => {
  expect(
    await fails(
      api(() => json(403, { message: 'Not allowed.' })).layer,
      (service) => service.version()
    )
  ).toEqual(new MailboxApiError({ message: 'Not allowed.' }))
})

test('prints no control characters from our error message', async () => {
  expect(
    await fails(
      api(() => json(403, { message: 'No\x1b[2J‮.' })).layer,
      (service) => service.version()
    )
  ).toEqual(new MailboxApiError({ message: 'No?[2J?.' }))
})

test('maps a state of the wrong shape to a MailboxApiError', async () => {
  expect(
    (
      await fails(
        api(() => json(200, { domains: 'x' })).layer,
        (service) => service.currentState()
      )
    )._tag
  ).toEqual('MailboxApiError')
})

test('an address stored under an older, looser pattern is read as it is and the plan removes it', async () => {
  // Two dots in a row: today's pattern refuses it.
  const old = 'old..name@acme.dev'
  const state = {
    apps: [
      {
        clientId: 'shop-client',
        domain: 'acme.dev',
        name: 'shop',
        senders: [old],
        series: { from: old, postalAddress: 'Acme, Dublin' },
        viewers: [old]
      }
    ],
    domains: ['acme.dev'],
    hasEnrollments: false,
    hasSeriesProviderKey: false,
    mailboxes: [{ address: old, domain: 'acme.dev', people: [old], state: 'active' }],
    people: [{ email: old, name: 'Old' }],
    seriesProvider: null,
    unsubscribePageNeededUntil: null
  }
  const { layer } = api(() => json(200, state))
  const current = await succeeds(layer, (service) => service.currentState())

  const { hasSeriesProviderKey: _hasKey, ...read } = state

  expect(Option.getOrThrow(current)).toEqual(read as never)
  expect(
    planChanges(
      {
        apps: [],
        domains: [Schema.decodeUnknownSync(DomainName)('acme.dev')],
        mailboxes: [],
        people: [],
        seriesProvider: null
      },
      Option.getOrThrow(current)
    )
  ).toEqual([
    { _tag: 'RevokeAccess', mailbox: old, person: old },
    { _tag: 'ArchiveMailbox', address: old },
    { _tag: 'RemoveApp', name: 'shop' },
    { _tag: 'RemovePerson', email: old }
  ] as never)
})

test('posts changes and accepts an empty answer', async () => {
  const { layer, requests } = api(() => new Response(null, { status: 204 }))

  await succeeds(layer, (service) =>
    service.applyChanges([{ _tag: 'AddDomain', domain: 'acme.dev' as never }])
  )

  expect(
    requests.map((request) => `${request.method} ${request.url}`)
  ).toEqual(['POST https://mail.acme.dev/api/admin/changes'])
})

test('fails a write when the app is not reachable', async () => {
  const { layer } = api(() => codeError('ENOTFOUND', 'not found'))

  expect(await fails(layer, (service) => service.applyChanges([]))).toEqual(
    new MailboxApiError({
      message:
        'The Courier Crow app is not reachable at mail.acme.dev. Run deploy first.'
    })
  )
})

test('purges a mailbox', async () => {
  const { layer, requests } = api(() =>
    json(200, { deletedMessages: 4, isFinished: false })
  )

  expect(
    await succeeds(layer, (service) =>
      service.purgeMailbox('hello@acme.dev' as never)
    )
  ).toEqual({ deletedMessages: 4, isFinished: false })
  expect(
    requests.map((request) => `${request.method} ${request.url}`)
  ).toEqual(['DELETE https://mail.acme.dev/api/admin/mailboxes/hello%40acme.dev'])
})

// The fake applies changes the way the API's applyChanges does, so CLI tests
// cannot pass on behaviour the API lacks.
test('the fake keeps the mailboxes of a removed domain and renames on AddPerson', async () => {
  const domain = Schema.decodeUnknownSync(DomainName)('old.io')
  const hello = Schema.decodeUnknownSync(EmailAddress)('hi@old.io')
  const chris = Schema.decodeUnknownSync(EmailAddress)('chris@example.com')
  const state: CurrentState = {
    apps: [],
    domains: [domain],
    mailboxes: [{ address: hello, domain, people: [chris], state: 'active' }],
    people: [{ email: chris, name: 'Chris' }],
    seriesProvider: null
  }

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* MailboxApi

      yield* service.applyChanges([
        { _tag: 'AddPerson', email: chris, name: 'Christoffer' },
        { _tag: 'RemoveDomain', domain }
      ])

      return yield* service.currentState()
    }).pipe(Effect.provide(MailboxApiFake({ state: Option.some(state) })))
  )

  expect(result).toEqual(
    Option.some({
      apps: [],
      domains: [],
      mailboxes: [{ address: hello, domain, people: [chris], state: 'active' }],
      people: [{ email: chris, name: 'Christoffer' }],
      seriesProvider: null
    })
  )
})

test('the fake refuses a client id another app has, like the unique column of the API, after the changes before it', async () => {
  const acme = Schema.decodeUnknownSync(DomainName)('acme.dev')
  const calls: MailboxApiFakeCalls = { appliedChanges: [], purged: [] }

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* MailboxApi
      const error = yield* Effect.flip(
        service.applyChanges([
          { _tag: 'AddApp', domain: acme, name: 'blog' },
          { _tag: 'AddApp', domain: acme, name: 'shop' },
          { _tag: 'SetAppClient', clientId: 'client-1', name: 'shop' },
          { _tag: 'SetAppClient', clientId: 'client-1', name: 'blog' }
        ])
      )
      const state = yield* service.currentState()

      return {
        clients: Option.getOrUndefined(state)?.apps.map((app) => app.clientId),
        error
      }
    }).pipe(Effect.provide(MailboxApiFake({ state: Option.none() }, calls)))
  )

  expect<unknown>(result).toEqual({
    clients: [null, 'client-1'],
    error: new MailboxApiError({
      message: 'Something went wrong on our side. Try again in a moment.'
    })
  })
})

test('the fake stores apps the way the API does: upserts, full lists, viewers leave with their person', async () => {
  const acme = Schema.decodeUnknownSync(DomainName)('acme.dev')
  const other = Schema.decodeUnknownSync(DomainName)('other.dev')
  const chris = Schema.decodeUnknownSync(EmailAddress)('chris@example.com')
  const sam = Schema.decodeUnknownSync(EmailAddress)('sam@example.com')
  const noReply = Schema.decodeUnknownSync(EmailAddress)('no-reply@other.dev')

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* MailboxApi

      yield* service.applyChanges([
        { _tag: 'AddApp', domain: acme, name: 'shop' },
        { _tag: 'AddApp', domain: acme, name: 'blog' },
        { _tag: 'SetAppClient', clientId: 'client-1', name: 'shop' },
        { _tag: 'AddApp', domain: other, name: 'shop' },
        { _tag: 'SetAppSenders', name: 'shop', senders: [noReply] },
        { _tag: 'SetAppViewers', name: 'shop', viewers: [sam, chris] },
        { _tag: 'SetAppViewers', name: 'missing', viewers: [chris] },
        { _tag: 'RemovePerson', email: sam },
        { _tag: 'RemoveApp', name: 'blog' },
        { _tag: 'SetSeriesProvider', provider: 'resend' },
        { _tag: 'SetAppSeries', name: 'shop', series: { from: noReply, postalAddress: 'Acme' } },
        { _tag: 'SetAppSeries', name: 'missing', series: { from: noReply, postalAddress: 'Acme' } }
      ])

      return yield* service.currentState()
    }).pipe(Effect.provide(MailboxApiFake({ state: Option.none() })))
  )

  expect<unknown>(result).toEqual(
    Option.some({
      apps: [
        {
          clientId: 'client-1',
          domain: 'other.dev',
          name: 'shop',
          senders: ['no-reply@other.dev'],
          series: { from: 'no-reply@other.dev', postalAddress: 'Acme' },
          viewers: ['chris@example.com']
        }
      ],
      domains: [],
      mailboxes: [],
      people: [],
      seriesProvider: 'resend'
    })
  )
})
