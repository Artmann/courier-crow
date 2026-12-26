import { expect, test } from 'bun:test'
import { DomainName, EmailAddress } from '@couriercrow/core'
import { Effect, Layer, Logger, Option, Schema, Scope } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'

import { DeliveryProblemQueries } from '../database/delivery-problem-queries'
import { DirectoryRepository } from '../database/directory-repository'
import { ReadingQueries } from '../database/reading-queries'
import { SendingQueries } from '../database/sending-queries'
import { seedExampleDirectory, TestDatabase } from '../database/test-database'
import { ThreadRepository } from '../database/thread-repository'
import { TransactionalQueries } from '../database/transactional-queries'
import { AccessKeys, IdentityAccessWithKeys } from '../identity/access-jwt'
import type { Caller } from '../identity/identity'
import { MailSenderRecording, SentMailLog } from '../sending/mail-sender'
import { SeriesServicesWithoutKey } from '../testing/series-services'
import { RawMailStore, RawMailStoreMemory } from '../storage/raw-mail-store'
import { IdentityFixed } from '../testing/identity-fixed'
import { OutreachServices } from '../testing/outreach-services'
import { makeWebHandler } from '../web-handler'
import type { ApiServices } from '../web-handler'

const decodeDomain = Schema.decodeUnknownSync(DomainName)
const decodeEmail = Schema.decodeUnknownSync(EmailAddress)

const shop: Caller = { _tag: 'SendingApp', name: 'shop' }
const blog: Caller = { _tag: 'SendingApp', name: 'blog' }
const chris: Caller = { _tag: 'Person', email: decodeEmail('chris@example.com') }

const baseLayer = Layer.mergeAll(
  DeliveryProblemQueries.layer,
  DirectoryRepository.layer,
  MailSenderRecording,
  RawMailStoreMemory,
  ReadingQueries.layer,
  OutreachServices,
  SendingQueries.layer,
  SeriesServicesWithoutKey,
  ThreadRepository.layer,
  TransactionalQueries.layer
).pipe(Layer.provideMerge(TestDatabase))

type Base = Layer.Success<typeof baseLayer>

type Answer = { body: Record<string, unknown>; status: number }

const acme = decodeDomain('acme.dev')

// The example directory with two apps: shop sends as no-reply@ and
// receipts@acme.dev, blog as news@acme.dev.
const seedApps = Effect.gen(function* () {
  yield* seedExampleDirectory
  yield* (yield* DirectoryRepository).applyChanges([
    { _tag: 'AddApp', domain: acme, name: 'blog' },
    { _tag: 'AddApp', domain: acme, name: 'shop' },
    {
      _tag: 'SetAppSenders',
      name: 'blog',
      senders: [decodeEmail('news@acme.dev')]
    },
    {
      _tag: 'SetAppSenders',
      name: 'shop',
      senders: [decodeEmail('no-reply@acme.dev'), decodeEmail('receipts@acme.dev')]
    },
    { _tag: 'SetAppClient', clientId: 'blog-client', name: 'blog' },
    { _tag: 'SetAppClient', clientId: 'shop-client', name: 'shop' }
  ])
})

async function setup() {
  const scope = await Effect.runPromise(Scope.make())
  const context = await Effect.runPromise(Layer.buildWithScope(baseLayer, scope))

  async function run<Value, Failure>(
    program: Effect.Effect<Value, Failure, Base>
  ): Promise<Value> {
    return Effect.runPromise(
      program.pipe(Effect.provideContext(context)) as Effect.Effect<
        Value,
        Failure,
        never
      >
    )
  }

  await run(seedApps)

  async function json(
    caller: Caller,
    method: string,
    path: string,
    body?: unknown
  ): Promise<Answer> {
    const services = Layer.merge(
      Layer.succeedContext(context),
      Layer.merge(IdentityFixed(caller), Logger.layer([Logger.make(() => undefined)]))
    ) as Layer.Layer<ApiServices>
    const response = await makeWebHandler(services).handler(
      new Request(`https://mail.acme.dev${path}`, {
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
        method
      })
    )
    const text = await response.text()

    return { body: text === '' ? null : JSON.parse(text), status: response.status }
  }

  const send = (body: Record<string, unknown>, caller: Caller = shop) =>
    json(caller, 'POST', '/api/transactional/messages', body)

  const sent = () =>
    run(
      Effect.gen(function* () {
        return yield* (yield* SentMailLog).mails
      })
    )

  const failWith = (
    reason: string | null,
    kind: 'refused' | 'uncertain' = 'refused'
  ) =>
    run(
      Effect.gen(function* () {
        yield* (yield* SentMailLog).failWith(reason, kind)
      })
    )

  const duringSend = (effect: Effect.Effect<void> | null) =>
    run(
      Effect.gen(function* () {
        yield* (yield* SentMailLog).duringSend(effect)
      })
    )

  const rows = () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient

        return yield* sql<Record<string, unknown>>`
          SELECT app_name, idempotency_key, from_address, to_address, reply_to,
            subject, template_name, state, outcome_uncertain, failure_reason,
            provider_message_id, body_expired
          FROM transactional_messages ORDER BY created_at, id
        `
      })
    )

  const sql = <Value>(
    statement: (client: SqlClient) => Effect.Effect<Value, unknown>
  ) =>
    run(
      Effect.gen(function* () {
        return yield* statement(yield* SqlClient)
      })
    )

  const stored = (key: string) =>
    run(
      Effect.gen(function* () {
        const body = yield* (yield* RawMailStore).get(key)

        return Option.isNone(body)
          ? null
          : yield* Effect.promise(() => new Response(body.value).text())
      })
    )

  return { duringSend, failWith, json, rows, run, send, sent, sql, stored }
}

const welcome = {
  from: 'no-reply@acme.dev',
  html: '<p>Welcome, Kim</p>',
  idempotencyKey: 'welcome-kim',
  replyTo: 'hello@acme.dev',
  subject: 'Welcome',
  templateName: 'welcome',
  text: 'Welcome, Kim',
  to: 'Kim@Example.com'
}

const sentResult = {
  id: expect.any(String),
  isOutcomeUncertain: false,
  notice: null,
  state: 'sent'
}

const uncertainMessage =
  'This message may already have been sent. Pass allowDuplicate to send it again.'

test('an app sends a message: the row, the stored bodies and the mail', async () => {
  const { json, rows, send, sent, stored } = await setup()
  const result = await send(welcome)

  expect(result).toEqual({ body: sentResult, status: 200 })

  const id = String(result.body.id)

  expect<unknown>(await sent()).toEqual([
    {
      attachments: [],
      cc: [],
      from: { address: 'no-reply@acme.dev', name: '' },
      html: '<p>Welcome, Kim</p>',
      inReplyTo: null,
      references: [],
      replyTo: 'hello@acme.dev',
      subject: 'Welcome',
      text: 'Welcome, Kim',
      to: ['kim@example.com']
    }
  ])
  expect(await rows()).toEqual([
    {
      app_name: 'shop',
      body_expired: 0,
      failure_reason: null,
      from_address: 'no-reply@acme.dev',
      idempotency_key: 'welcome-kim',
      outcome_uncertain: 0,
      provider_message_id: '<recorded-1@recording.test>',
      reply_to: 'hello@acme.dev',
      state: 'sent',
      subject: 'Welcome',
      template_name: 'welcome',
      to_address: 'kim@example.com'
    }
  ])
  expect(await stored(`transactional/acme.dev/${id}.html`)).toEqual(
    '<p>Welcome, Kim</p>'
  )
  expect(await stored(`transactional/acme.dev/${id}.txt`)).toEqual('Welcome, Kim')
  expect(await json(shop, 'GET', `/api/transactional/messages/${id}`)).toEqual({
    body: {
      createdAt: expect.any(String),
      deliveryProblems: [],
      failureReason: null,
      from: 'no-reply@acme.dev',
      id,
      idempotencyKey: 'welcome-kim',
      isOutcomeUncertain: false,
      notice: null,
      replyTo: 'hello@acme.dev',
      sentAt: expect.any(String),
      state: 'sent',
      subject: 'Welcome',
      templateName: 'welcome',
      to: 'kim@example.com'
    },
    status: 200
  })
})

test('an address that unsubscribed from the series of the app still gets its transactional mail', async () => {
  const { rows, send, sent, sql } = await setup()

  await sql((client) =>
    client`
      INSERT INTO suppressions (app_name, address, reason, created_at)
      VALUES ('shop', 'kim@example.com', 'unsubscribed', '2026-11-01T00:00:00.000Z')
    `
  )

  expect(await send(welcome)).toEqual({ body: sentResult, status: 200 })
  expect<unknown>((await sent()).map((mail) => mail.to)).toEqual([['kim@example.com']])
  expect((await rows()).map((row) => row.state)).toEqual(['sent'])
})

test('control characters leave the subject and the template name, and a missing template name is unnamed', async () => {
  const { rows, send, sent } = await setup()
  const { templateName: _templateName, ...withoutName } = welcome

  await send({ ...withoutName, subject: 'Wel\r\ncome\u0000' })

  expect((await sent()).map((mail) => mail.subject)).toEqual(['Wel come'])
  expect((await rows()).map((row) => [row.subject, row.template_name])).toEqual([
    ['Wel come', 'unnamed']
  ])
})

test('sending the same message again with the same key gives the first result and sends once', async () => {
  const { send, sent } = await setup()
  const first = await send(welcome)
  const second = await send({ ...welcome, to: 'kim@example.com' })

  expect(second).toEqual(first)
  expect((await sent()).length).toEqual(1)
})

test('two sends with one key at the same time send once; the second is told to wait', async () => {
  const { duringSend, send, sent } = await setup()
  let second: Answer | null = null

  await duringSend(
    Effect.promise(async () => {
      second = await send(welcome)
    })
  )

  const first = await send(welcome)

  expect(first).toEqual({ body: sentResult, status: 200 })
  expect<unknown>(second).toEqual({
    body: { message: 'This message is being sent. Try again in a moment.' },
    status: 409
  })
  expect((await sent()).length).toEqual(1)
})

test('a retry after the bodies expired stores them again and marks them kept', async () => {
  const { failWith, rows, send, sql, stored } = await setup()

  await failWith('the recipient is not allowed')

  const failed = await send(welcome)
  const id = String(failed.body.id)

  // The daily run expired the bodies of the failed message.
  await sql((client) =>
    client`UPDATE transactional_messages SET body_expired = 1 WHERE id = ${id}`
  )
  await failWith(null)
  await send(welcome)

  expect({
    expired: (await rows()).map((row) => row.body_expired),
    html: await stored(`transactional/acme.dev/${id}.html`)
  }).toEqual({ expired: [0], html: '<p>Welcome, Kim</p>' })
})

test('a definite failure says why, and the same key sends it again', async () => {
  const { failWith, rows, send, sent } = await setup()

  await failWith('the recipient is not allowed')

  const failed = await send(welcome)

  expect(failed).toEqual({
    body: {
      id: expect.any(String),
      isOutcomeUncertain: false,
      notice:
        'The message to kim@example.com was not sent: the recipient is not allowed. Send it again with the same idempotencyKey to retry.',
      state: 'failed'
    },
    status: 200
  })

  await failWith(null)

  const retried = await send(welcome)

  expect(retried).toEqual({
    body: { ...sentResult, id: failed.body.id },
    status: 200
  })
  expect((await sent()).length).toEqual(1)
  expect((await rows()).map((row) => row.state)).toEqual(['sent'])
})

test('a blocked address gets its own notice', async () => {
  const { failWith, send } = await setup()

  await failWith('an address is blocked by Cloudflare')

  expect((await send(welcome)).body.notice).toEqual(
    'The message to kim@example.com was not sent. Cloudflare blocks an address for a while after mail to it bounced or was marked as spam. Check the address. Sending again with the same idempotencyKey works only after the block ends.'
  )
})

test('the daily limit and the rate limit get their own notices', async () => {
  const { failWith, send } = await setup()

  await failWith('daily sending limit reached')

  expect((await send(welcome)).body.notice).toEqual(
    "Cloudflare's daily sending limit for this account is reached. Send it again tomorrow with the same idempotencyKey, or ask Cloudflare to raise the limit."
  )

  await failWith('sending rate limit reached')

  expect((await send({ ...welcome, idempotencyKey: 'other' })).body.notice).toEqual(
    'Cloudflare is limiting how fast this account can send. Wait a minute and send it again with the same idempotencyKey.'
  )
})

test('an uncertain failure is not sent again unless the app passes allowDuplicate', async () => {
  const { failWith, send, sent } = await setup()

  await failWith('the mail service did not answer', 'uncertain')

  const failed = await send(welcome)

  expect(failed).toEqual({
    body: {
      id: expect.any(String),
      isOutcomeUncertain: true,
      notice:
        'We could not confirm that the message to kim@example.com was sent. Check with the recipient before sending it again with allowDuplicate.',
      state: 'failed'
    },
    status: 200
  })

  await failWith(null)

  expect(await send(welcome)).toEqual({
    body: { message: uncertainMessage },
    status: 409
  })
  expect(await send({ ...welcome, allowDuplicate: true })).toEqual({
    body: { ...sentResult, id: failed.body.id },
    status: 200
  })
  expect((await sent()).length).toEqual(2)
})

test('a confirmed retry of an uncertain message that is refused stays uncertain', async () => {
  const { failWith, send } = await setup()

  await failWith('the mail service did not answer', 'uncertain')
  await send(welcome)
  await failWith('the recipient is not allowed')

  expect((await send({ ...welcome, allowDuplicate: true })).body).toEqual({
    id: expect.any(String),
    isOutcomeUncertain: true,
    notice:
      'We could not confirm that the message to kim@example.com was sent. Check with the recipient before sending it again with allowDuplicate.',
    state: 'failed'
  })
})

test('a message queued for more than 5 minutes counts as failed and uncertain', async () => {
  const { json, send, sent, sql } = await setup()
  const first = await send(welcome)
  const id = String(first.body.id)
  const longAgo = new Date(Date.now() - 6 * 60_000).toISOString()

  await sql((client) =>
    client`
      UPDATE transactional_messages SET state = 'queued', queued_at = ${longAgo}
      WHERE id = ${id}
    `
  )

  expect((await json(shop, 'GET', `/api/transactional/messages/${id}`)).body).toEqual(
    expect.objectContaining({
      failureReason: 'the send did not finish',
      isOutcomeUncertain: true,
      state: 'failed'
    })
  )
  expect(await send(welcome)).toEqual({
    body: { message: uncertainMessage },
    status: 409
  })
  expect((await send({ ...welcome, allowDuplicate: true })).body).toEqual({
    ...sentResult,
    id
  })
  expect((await sent()).length).toEqual(2)
})

test('a message queued less than 5 minutes ago is being sent', async () => {
  const { send, sql } = await setup()
  const first = await send(welcome)

  await sql((client) =>
    client`
      UPDATE transactional_messages SET state = 'queued'
      WHERE id = ${String(first.body.id)}
    `
  )

  expect(await send(welcome)).toEqual({
    body: { message: 'This message is being sent. Try again in a moment.' },
    status: 409
  })
})

test('a key used again for a different message is refused', async () => {
  const { send, sent } = await setup()

  await send(welcome)

  expect(await send({ ...welcome, subject: 'Welcome back' })).toEqual({
    body: {
      message:
        'idempotencyKey "welcome-kim" was already used for a different message. Use a new key for a new message.'
    },
    status: 422
  })
  expect((await sent()).length).toEqual(1)
})

test('the same key in two apps is two messages', async () => {
  const { send, sent } = await setup()

  await send(welcome)
  await send({ ...welcome, from: 'news@acme.dev' }, blog)

  expect((await sent()).length).toEqual(2)
})

test('every message needs an idempotency key', async () => {
  const { send, sent } = await setup()
  const { idempotencyKey: _key, ...withoutKey } = welcome
  const refused = {
    body: {
      message:
        'Give every message an idempotencyKey, for example the id of the thing it is about. It makes retries safe.'
    },
    status: 422
  }

  expect(await send(withoutKey)).toEqual(refused)
  expect(await send({ ...welcome, idempotencyKey: '  ' })).toEqual(refused)
  expect(await send({ ...welcome, idempotencyKey: 'k'.repeat(201) })).toEqual({
    body: {
      message: 'The idempotencyKey is too long. Keep it to 200 characters or fewer.'
    },
    status: 422
  })
  expect(await sent()).toEqual([])
})

test('an app sends only as its own senders', async () => {
  const { send, sent } = await setup()

  expect(await send({ ...welcome, from: 'billing@acme.dev' })).toEqual({
    body: {
      message:
        'shop cannot send as billing@acme.dev. Add "billing" to the senders of shop in mail.config.ts and deploy.'
    },
    status: 422
  })
  expect(await send({ ...welcome, from: 'no-reply@other.dev' })).toEqual({
    body: { message: 'shop can only send from acme.dev addresses.' },
    status: 422
  })
  expect(await send({ ...welcome, from: 'nobody' })).toEqual({
    body: { message: 'shop can only send from acme.dev addresses.' },
    status: 422
  })
  expect(await sent()).toEqual([])
})

test('recipients, subjects and bodies are checked', async () => {
  const { send, sent } = await setup()

  expect(await send({ ...welcome, to: 'kim' })).toEqual({
    body: { message: '"kim" is not a valid email address. Check it and try again.' },
    status: 422
  })
  expect(await send({ ...welcome, to: 'kim<x@example.com' })).toEqual({
    body: {
      message: '"kim<x@example.com" is not a valid email address. Check it and try again.'
    },
    status: 422
  })
  expect(await send({ ...welcome, to: 'kim@example.com;x' })).toEqual({
    body: {
      message: '"kim@example.com;x" is not a valid email address. Check it and try again.'
    },
    status: 422
  })
  expect(await send({ ...welcome, replyTo: 'hello' })).toEqual({
    body: {
      message: '"hello" is not a valid email address. Check it and try again.'
    },
    status: 422
  })
  expect(await send({ ...welcome, subject: 's'.repeat(1001) })).toEqual({
    body: {
      message: 'The subject is too long. Keep it to 1000 characters or fewer.'
    },
    status: 422
  })
  expect(await send({ ...welcome, html: '', text: '' })).toEqual({
    body: { message: 'The message is empty. Give it HTML, text or both.' },
    status: 422
  })
  expect(await send({ ...welcome, html: 'h'.repeat(500_001) })).toEqual({
    body: {
      message:
        'The message is too large (501 KB of HTML). Keep each of HTML and text under 500 KB.'
    },
    status: 413
  })
  expect(await send({ ...welcome, text: 't'.repeat(600_000) })).toEqual({
    body: {
      message:
        'The message is too large (600 KB of text). Keep each of HTML and text under 500 KB.'
    },
    status: 413
  })
  expect(await sent()).toEqual([])
})

test('people and the deploy command cannot send or read', async () => {
  const { json, send } = await setup()
  const refused = {
    body: {
      message: 'Only apps declared in mail.config.ts can send through this endpoint.'
    },
    status: 403
  }

  expect(await send(welcome, chris)).toEqual(refused)
  expect(await send(welcome, { _tag: 'DeployClient' })).toEqual(refused)
  expect(await json(chris, 'GET', '/api/transactional/messages/x')).toEqual(refused)
})

// A real Access identity with one signing key, and a signed service token.
async function accessIdentity() {
  const algorithm = { hash: 'SHA-256', name: 'RSASSA-PKCS1-v1_5' }
  const pair = await crypto.subtle.generateKey(
    { ...algorithm, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ['sign', 'verify']
  )
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
  const base64Url = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '')
  const encode = (value: unknown) =>
    base64Url(new TextEncoder().encode(JSON.stringify(value)))
  const settings = {
    audience: 'audience',
    deployClientId: 'deploy-client',
    teamDomain: 'acme.cloudflareaccess.com'
  }

  const tokenFor = async (clientId: string) => {
    const data = `${encode({ alg: 'RS256', kid: 'key-1' })}.${encode({
      aud: [settings.audience],
      common_name: clientId,
      exp: Math.floor(Date.now() / 1000) + 600,
      iss: `https://${settings.teamDomain}`
    })}`
    const signature = await crypto.subtle.sign(
      algorithm,
      pair.privateKey,
      new TextEncoder().encode(data)
    )

    return `${data}.${base64Url(new Uint8Array(signature))}`
  }

  const identity = IdentityAccessWithKeys(settings).pipe(
    Layer.provide(
      Layer.succeed(
        AccessKeys,
        AccessKeys.of({
          fetch: () =>
            Effect.succeed([{ e: jwk.e ?? '', kid: 'key-1', kty: 'RSA', n: jwk.n ?? '' }])
        })
      )
    )
  )

  return { identity, tokenFor }
}

test('a service token that no app uses is refused everywhere with the app-removed message, through the real identity', async () => {
  const scope = await Effect.runPromise(Scope.make())
  const context = await Effect.runPromise(
    Layer.buildWithScope(baseLayer, scope).pipe(
      Effect.tap((built) =>
        seedApps.pipe(Effect.provideContext(built)) as Effect.Effect<void>
      )
    )
  )
  const { identity, tokenFor } = await accessIdentity()
  const services = Layer.merge(
    Layer.succeedContext(context),
    Layer.merge(
      identity.pipe(Layer.provide(Layer.succeedContext(context))),
      Logger.layer([Logger.make(() => undefined)])
    )
  ) as Layer.Layer<ApiServices>
  const handler = makeWebHandler(services).handler
  const answer = async (method: string, path: string, clientId: string) => {
    const response = await handler(
      new Request(`https://mail.acme.dev${path}`, {
        ...(method === 'POST'
          ? {
              body: JSON.stringify(welcome),
              headers: {
                'cf-access-jwt-assertion': await tokenFor(clientId),
                'content-type': 'application/json'
              }
            }
          : { headers: { 'cf-access-jwt-assertion': await tokenFor(clientId) } }),
        method
      })
    )

    return { body: await response.json(), status: response.status }
  }
  const refused = {
    body: {
      message:
        'These credentials are not in use. The app was removed from mail.config.ts, or its secret was rotated. Use the latest credentials from bunx couriercrow deploy or bunx couriercrow rotate-app-secret.'
    },
    status: 403
  }

  // shop's token works; then shop is removed, and the same token is refused.
  expect((await answer('POST', '/api/transactional/messages', 'shop-client')).status).toEqual(
    200
  )

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* (yield* DirectoryRepository).applyChanges([{ _tag: 'RemoveApp', name: 'shop' }])
    }).pipe(Effect.provideContext(context)) as Effect.Effect<void>
  )

  expect([
    await answer('POST', '/api/transactional/messages', 'shop-client'),
    await answer('GET', '/api/transactional/messages/x', 'shop-client'),
    await answer('GET', '/api/me', 'never-known'),
    await answer('GET', '/api/admin/state', 'never-known')
  ]).toEqual([refused, refused, refused, refused])
})

test('an app whose row is gone while it calls cannot send', async () => {
  const { send } = await setup()

  expect(await send(welcome, { _tag: 'SendingApp', name: 'gone' })).toEqual({
    body: {
      message:
        'These credentials are not in use. The app was removed from mail.config.ts, or its secret was rotated. Use the latest credentials from bunx couriercrow deploy or bunx couriercrow rotate-app-secret.'
    },
    status: 403
  })
})

test('an app cannot read the messages of another app', async () => {
  const { json, send } = await setup()
  const result = await send(welcome)
  const notFound = {
    body: { message: 'This message does not exist. Check the id.' },
    status: 404
  }

  expect(
    await json(blog, 'GET', `/api/transactional/messages/${String(result.body.id)}`)
  ).toEqual(notFound)
  expect(await json(shop, 'GET', '/api/transactional/messages/missing')).toEqual(
    notFound
  )
})
