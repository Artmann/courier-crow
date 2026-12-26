import { expect, test } from 'bun:test'
import { DomainName, EmailAddress } from '@couriercrow/core'
import { Effect, Layer, Logger, Schema, Scope } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'

import { DeliveryProblemQueries } from '../database/delivery-problem-queries'
import { DirectoryRepository } from '../database/directory-repository'
import { ReadingQueries } from '../database/reading-queries'
import { SendingQueries } from '../database/sending-queries'
import { seedExampleDirectory, TestDatabase } from '../database/test-database'
import { ThreadRepository } from '../database/thread-repository'
import { TransactionalQueries } from '../database/transactional-queries'
import type { Caller } from '../identity/identity'
import { MailSenderRecording } from '../sending/mail-sender'
import { SeriesServicesWithoutKey } from '../testing/series-services'
import { RawMailStore, RawMailStoreMemory } from '../storage/raw-mail-store'
import { IdentityFixed } from '../testing/identity-fixed'
import { OutreachServices } from '../testing/outreach-services'
import { makeWebHandler } from '../web-handler'
import type { ApiServices } from '../web-handler'

const decodeDomain = Schema.decodeUnknownSync(DomainName)
const decodeEmail = Schema.decodeUnknownSync(EmailAddress)

const chris: Caller = { _tag: 'Person', email: decodeEmail('chris@example.com') }
const sam: Caller = { _tag: 'Person', email: decodeEmail('sam@example.com') }
const shop: Caller = { _tag: 'SendingApp', name: 'shop' }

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

const acme = decodeDomain('acme.dev')

// shop is viewed by Chris, blog by Sam.
const seedApps = Effect.gen(function* () {
  yield* seedExampleDirectory
  yield* (yield* DirectoryRepository).applyChanges([
    { _tag: 'AddApp', domain: acme, name: 'blog' },
    { _tag: 'AddApp', domain: acme, name: 'shop' },
    { _tag: 'SetAppSenders', name: 'blog', senders: [decodeEmail('news@acme.dev')] },
    {
      _tag: 'SetAppSenders',
      name: 'shop',
      senders: [decodeEmail('no-reply@acme.dev')]
    },
    { _tag: 'SetAppViewers', name: 'blog', viewers: [decodeEmail('sam@example.com')] },
    {
      _tag: 'SetAppViewers',
      name: 'shop',
      viewers: [decodeEmail('chris@example.com')]
    }
  ])
})

interface Row {
  app?: string
  bodyExpired?: boolean
  createdAt: string
  id: string
  providerMessageId?: string
  queuedAt?: string
  state?: 'failed' | 'queued' | 'sent'
  subject?: string
  to?: string
  uncertain?: boolean
}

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

  async function json(caller: Caller, path: string) {
    const services = Layer.merge(
      Layer.succeedContext(context),
      Layer.merge(IdentityFixed(caller), Logger.layer([Logger.make(() => undefined)]))
    ) as Layer.Layer<ApiServices>
    const response = await makeWebHandler(services).handler(
      new Request(`https://mail.acme.dev${path}`)
    )
    const text = await response.text()

    return {
      body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
      status: response.status
    }
  }

  // A stored message row, without going through a send.
  const insert = (row: Row) =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient

        yield* sql`
          INSERT INTO transactional_messages (
            id, app_name, idempotency_key, content_hash, from_address,
            to_address, subject, template_name, state, outcome_uncertain,
            body_expired, created_at, queued_at, provider_message_id
          ) VALUES (
            ${row.id}, ${row.app ?? 'shop'}, ${`key-${row.id}`}, 'hash',
            'no-reply@acme.dev', ${row.to ?? 'kim@example.com'},
            ${row.subject ?? 'Welcome'}, 'welcome', ${row.state ?? 'sent'},
            ${row.uncertain === true ? 1 : 0}, ${row.bodyExpired === true ? 1 : 0},
            ${row.createdAt}, ${row.queuedAt ?? row.createdAt},
            ${row.providerMessageId ?? null}
          )
        `
      })
    )

  const put = (key: string, value: string) =>
    run(
      Effect.gen(function* () {
        yield* (yield* RawMailStore).put(key, new TextEncoder().encode(value))
      })
    )

  return { insert, json, put, run }
}

// The ids, or the states, of the messages on a page.
function listed(
  answer: { body: Record<string, unknown> | null },
  field: 'id' | 'state' = 'id'
): string[] {
  const messages = (answer.body?.messages ?? []) as Record<string, string>[]

  return messages.map((message) => String(message[field]))
}

function at(minute: number): string {
  return new Date(Date.UTC(2026, 10, 24, 10, minute)).toISOString()
}

function entry(id: string, createdAt: string, overrides: Record<string, unknown> = {}) {
  return {
    createdAt,
    deliveryProblemKind: null,
    id,
    isOutcomeUncertain: false,
    state: 'sent',
    subject: 'Welcome',
    templateName: 'welcome',
    to: 'kim@example.com',
    ...overrides
  }
}

test('a person sees the apps they view, in the app list and in /api/me', async () => {
  const { json } = await setup()

  expect(await json(chris, '/api/apps')).toEqual({
    body: { apps: [{ domain: 'acme.dev', name: 'shop' }] },
    status: 200
  })
  expect(await json(sam, '/api/apps')).toEqual({
    body: { apps: [{ domain: 'acme.dev', name: 'blog' }] },
    status: 200
  })
  expect((await json(chris, '/api/me')).body?.apps).toEqual([
    { domain: 'acme.dev', name: 'shop' }
  ])
})

test('the log lists 50 messages a page, newest first, with a cursor that holds', async () => {
  const { insert, json } = await setup()

  for (let minute = 0; minute < 51; minute += 1) {
    await insert({ createdAt: at(minute), id: `m-${String(minute).padStart(2, '0')}` })
  }

  await insert({ app: 'blog', createdAt: at(59), id: 'blog-1' })

  const first = await json(chris, '/api/apps/shop/messages')
  const firstMessages = first.body?.messages as { id: string }[]

  expect(firstMessages.length).toEqual(50)
  expect(firstMessages[0]).toEqual(entry('m-50', at(50)))
  expect(firstMessages.at(-1)?.id).toEqual('m-01')

  // A message that arrives meanwhile does not move the next page.
  await insert({ createdAt: at(58), id: 'newer' })

  const second = await json(
    chris,
    `/api/apps/shop/messages?cursor=${encodeURIComponent(String(first.body?.nextCursor))}`
  )

  expect(second).toEqual({
    body: { messages: [entry('m-00', at(0))], nextCursor: null },
    status: 200
  })
})

test('Failed lists failed messages and the ones whose send never finished', async () => {
  const { insert, json } = await setup()
  const now = Date.now()
  const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000).toISOString()

  await insert({ createdAt: minutesAgo(30), id: 'sent' })
  await insert({ createdAt: minutesAgo(20), id: 'failed', state: 'failed' })
  await insert({ createdAt: minutesAgo(10), id: 'stuck', state: 'queued' })
  await insert({ createdAt: minutesAgo(1), id: 'sending', state: 'queued' })

  expect(await json(chris, '/api/apps/shop/messages?state=failed')).toEqual({
    body: {
      messages: [
        entry('stuck', minutesAgo(10), { isOutcomeUncertain: true, state: 'failed' }),
        entry('failed', minutesAgo(20), { state: 'failed' })
      ],
      nextCursor: null
    },
    status: 200
  })
  expect(
    listed(await json(chris, '/api/apps/shop/messages?state=all'), 'state')
  ).toEqual(['queued', 'failed', 'failed', 'sent'])
})

test('mail that bounced is listed under Failed, mail marked as spam is not, and both say so', async () => {
  const { insert, json, run } = await setup()

  for (const [index, id] of ['arrived', 'bounced', 'complained'].entries()) {
    await insert({ createdAt: at(index), id, providerMessageId: `<${id}@acme.dev>` })
  }

  await run(
    Effect.gen(function* () {
      const queries = yield* DeliveryProblemQueries

      for (const kind of ['bounced', 'complained'] as const) {
        yield* queries.record({
          detail: kind === 'bounced' ? '550 5.1.1 User unknown' : null,
          isPermanent: kind === 'bounced',
          kind,
          occurredAt: at(30),
          providerMessageId: `<${kind}@acme.dev>`,
          recipient: decodeEmail('kim@example.com')
        })
      }
    })
  )

  expect((await json(chris, '/api/apps/shop/messages')).body?.messages).toEqual([
    entry('complained', at(2), { deliveryProblemKind: 'complained' }),
    entry('bounced', at(1), { deliveryProblemKind: 'bounced' }),
    entry('arrived', at(0))
  ])
  expect((await json(chris, '/api/apps/shop/messages?state=failed')).body?.messages).toEqual([
    entry('bounced', at(1), { deliveryProblemKind: 'bounced' })
  ])

  const expected = [
    {
      detail: '550 5.1.1 User unknown',
      isPermanent: true,
      kind: 'bounced',
      occurredAt: at(30),
      recipient: 'kim@example.com'
    }
  ]

  expect(
    (await json(chris, '/api/apps/shop/messages/bounced')).body?.deliveryProblems
  ).toEqual(expected)
  // The app reads its own message.
  expect((await json(shop, '/api/transactional/messages/bounced')).body?.deliveryProblems).toEqual(
    expected
  )
})

test('search finds the recipient or the subject, and takes % and _ as they are', async () => {
  const { insert, json } = await setup()

  await insert({ createdAt: at(1), id: 'a', subject: 'Your receipt', to: 'kim@example.com' })
  await insert({ createdAt: at(2), id: 'b', subject: '100% off', to: 'lee@example.com' })
  await insert({ createdAt: at(3), id: 'c', subject: 'Welcome', to: 'sam_x@example.com' })
  await insert({ createdAt: at(4), id: 'd', subject: 'Welcome', to: 'samyx@example.com' })

  const ids = async (search: string) =>
    listed(
      await json(chris, `/api/apps/shop/messages?search=${encodeURIComponent(search)}`)
    )

  expect(await ids('RECEIPT')).toEqual(['a'])
  expect(await ids('kim@')).toEqual(['a'])
  expect(await ids('100%')).toEqual(['b'])
  expect(await ids('sam_x')).toEqual(['c'])
  expect(await ids('  ')).toEqual(['d', 'c', 'b', 'a'])
})

test('a recipient stored before the pattern was tightened is listed as stored', async () => {
  const { insert, json } = await setup()

  await insert({ createdAt: '2026-11-01T00:00:00.000Z', id: 'old', to: 'kim@localhost' })

  const log = await json(chris, '/api/apps/shop/messages')
  const message = await json(chris, '/api/apps/shop/messages/old')

  const entries = (log.body?.['messages'] ?? []) as { to: string }[]

  expect([entries.map((entry) => entry.to), message.body?.['to']]).toEqual([
    ['kim@localhost'],
    'kim@localhost'
  ])
})

test('only viewers read a log, and an unknown app is a 404', async () => {
  const { insert, json } = await setup()

  await insert({ createdAt: at(1), id: 'a' })

  const notViewer = {
    body: {
      message:
        'You cannot view the log of shop. Ask the owner to add you to its viewers in mail.config.ts.'
    },
    status: 403
  }
  const unknown = {
    body: { message: 'This app does not exist. Check mail.config.ts.' },
    status: 404
  }

  expect(await json(sam, '/api/apps/shop/messages')).toEqual(notViewer)
  expect(await json(sam, '/api/apps/shop/messages/a')).toEqual(notViewer)
  expect(await json(chris, '/api/apps/nope/messages')).toEqual(unknown)
  expect(await json(chris, '/api/apps/nope/messages/a')).toEqual(unknown)
  expect(await json(shop, '/api/apps')).toEqual({
    body: { message: 'These endpoints are for people.' },
    status: 403
  })
})

test('the details carry the stored HTML and text, or say they are gone', async () => {
  const { insert, json, put } = await setup()

  await insert({ createdAt: at(1), id: 'kept' })
  await insert({ bodyExpired: true, createdAt: at(2), id: 'old' })
  await insert({ app: 'blog', createdAt: at(3), id: 'other' })
  await put('transactional/acme.dev/kept.html', '<p>Welcome</p>')
  await put('transactional/acme.dev/kept.txt', 'Welcome')

  const details = {
    createdAt: at(1),
    deliveryProblems: [],
    failureReason: null,
    from: 'no-reply@acme.dev',
    html: '<p>Welcome</p>',
    id: 'kept',
    idempotencyKey: 'key-kept',
    isBodyExpired: false,
    isOutcomeUncertain: false,
    notice: null,
    replyTo: null,
    sentAt: null,
    state: 'sent',
    subject: 'Welcome',
    templateName: 'welcome',
    text: 'Welcome',
    to: 'kim@example.com'
  }

  expect(await json(chris, '/api/apps/shop/messages/kept')).toEqual({
    body: details,
    status: 200
  })
  expect(await json(chris, '/api/apps/shop/messages/old')).toEqual({
    body: {
      ...details,
      createdAt: at(2),
      html: null,
      id: 'old',
      idempotencyKey: 'key-old',
      isBodyExpired: true,
      text: null
    },
    status: 200
  })
  expect(await json(chris, '/api/apps/shop/messages/other')).toEqual({
    body: { message: 'This message does not exist. Check the id.' },
    status: 404
  })
})

test('a removed app keeps its log, and it is readable again once the app is back', async () => {
  const { insert, json, run } = await setup()

  await insert({ createdAt: at(1), id: 'a' })
  await run(
    Effect.gen(function* () {
      yield* (yield* DirectoryRepository).applyChanges([
        { _tag: 'RemoveApp', name: 'shop' }
      ])
    })
  )

  expect((await json(chris, '/api/apps/shop/messages')).status).toEqual(404)

  await run(seedApps)

  expect(listed(await json(chris, '/api/apps/shop/messages'))).toEqual(['a'])
})
