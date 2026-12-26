import { expect, test } from 'bun:test'
import { EmailAddress } from '@couriercrow/core'
import type { MessageId, ThreadId } from '@couriercrow/core'
import { Context, Effect, Layer, Logger, Schema, Scope } from 'effect'
import { SqlError, UnknownError } from 'effect/sql/SqlError'

import { Branding } from '../branding'
import { DatabaseTimeout } from '../database/database-timeout'
import { DeliveryProblemQueries } from '../database/delivery-problem-queries'
import { DirectoryRepository } from '../database/directory-repository'
import { ReadingQueries } from '../database/reading-queries'
import { SendingQueries } from '../database/sending-queries'
import { seedExampleDirectory, TestDatabase } from '../database/test-database'
import { ThreadRepository } from '../database/thread-repository'
import { TransactionalQueries } from '../database/transactional-queries'
import { NotSignedIn } from '../http-errors'
import {
  AccessKeys,
  AccessKeysUnavailable,
  IdentityAccessWithKeys
} from '../identity/access-jwt'
import { Identity } from '../identity/identity'
import type { Caller } from '../identity/identity'
import {
  RawMailStore,
  RawMailStoreMemory,
  StorageError
} from '../storage/raw-mail-store'
import { MailSenderRecording } from '../sending/mail-sender'
import { SeriesServicesWithoutKey } from '../testing/series-services'
import { IdentityFixed } from '../testing/identity-fixed'
import { OutreachServices } from '../testing/outreach-services'
import { seedMail } from '../testing/seed-mail'
import { makeWebHandler } from '../web-handler'
import type { ApiServices } from '../web-handler'
import { contentDisposition } from './reading-handlers'
import { FindSiteIcon } from './site-icon'

const decodeEmail = Schema.decodeUnknownSync(EmailAddress)

const chris: Caller = { _tag: 'Person', email: decodeEmail('chris@example.com') }
const sam: Caller = { _tag: 'Person', email: decodeEmail('sam@example.com') }
const stranger: Caller = {
  _tag: 'Person',
  email: decodeEmail('chris@other.com')
}

const notSignedIn = Layer.succeed(
  Identity,
  Identity.of({
    caller: () =>
      Effect.fail(new NotSignedIn({ message: 'Sign in to continue.' }))
  })
)

function isCaller(value: Caller | Layer.Layer<Identity>): value is Caller {
  return !Layer.isLayer(value)
}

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

// A mailbox with mail in it, stored by the real receiving code. Every test
// gets its own database and its own object store.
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

  await run(seedExampleDirectory)

  const hello = await run(seedMail('plain', 'hello@acme.dev'))
  const billing = await run(seedMail('html-with-attachment', 'billing@acme.dev'))

  if (hello._tag !== 'Stored' || billing._tag !== 'Stored') {
    throw new Error('The test mail was not stored.')
  }

  function handlerFor(
    who: Caller | Layer.Layer<Identity>,
    replace: (context: Context.Context<Base>) => Context.Context<Base> = (
      same
    ) => same,
    logs: unknown[] = []
  ) {
    const identity = isCaller(who) ? IdentityFixed(who) : who
    const services = Layer.merge(
      Layer.succeedContext(replace(context)),
      Layer.merge(
        identity,
        Logger.layer([
          Logger.make((options) => {
            logs.push(options.message)
          })
        ])
      )
    ) as Layer.Layer<ApiServices>

    return makeWebHandler(services).handler
  }

  async function call(
    caller: Caller,
    path: string,
    init?: RequestInit
  ): Promise<Response> {
    return handlerFor(caller)(new Request(`https://mail.acme.dev${path}`, init))
  }

  async function json(
    caller: Caller,
    path: string,
    init?: RequestInit
  ): Promise<{ body: unknown; status: number }> {
    const response = await call(caller, path, init)
    const text = await response.text()

    return { body: text === '' ? null : JSON.parse(text), status: response.status }
  }

  return {
    billing,
    call,
    context,
    handlerFor,
    hello,
    json,
    run
  }
}

// The branding without app.branding in the config.
const courierCrow = { accentColor: null, name: 'Courier Crow' }

const noAccessToBilling =
  'You do not have access to billing@acme.dev. Ask the owner to add you to that mailbox in mail.config.ts.'
const threadGone =
  'This thread no longer exists. Go back to the mailbox and refresh.'

test('me lists the mailboxes of the person with unread counts, and their name', async () => {
  const { json } = await setup()

  expect(await json(chris, '/api/me')).toEqual({
    body: {
      apps: [],
      branding: courierCrow,
      email: 'chris@example.com',
      mailboxes: [
        { address: 'billing@acme.dev', state: 'active', unreadCount: 1 },
        { address: 'hello@acme.dev', state: 'active', unreadCount: 1 }
      ],
      name: 'Chris'
    },
    status: 200
  })
  expect(await json(sam, '/api/me')).toEqual({
    body: {
      apps: [],
      branding: courierCrow,
      email: 'sam@example.com',
      mailboxes: [
        { address: 'hello@acme.dev', state: 'active', unreadCount: 1 }
      ],
      name: 'Sam'
    },
    status: 200
  })
})

test('me gives the branding of the deployment', async () => {
  const { handlerFor } = await setup()
  const response = await handlerFor(chris, (context) =>
    Context.add(context, Branding, { accentColor: '#2563eb', name: 'Acme Mail' })
  )(new Request('https://mail.acme.dev/api/me'))
  const body: unknown = await response.json()

  expect(typeof body === 'object' && body !== null && 'branding' in body ? body.branding : undefined).toEqual({
    accentColor: '#2563eb',
    name: 'Acme Mail'
  })
})

test('me shows an archived mailbox with its state', async () => {
  const { json, run } = await setup()

  await run(
    Effect.gen(function* () {
      yield* (yield* DirectoryRepository).applyChanges([
        { _tag: 'ArchiveMailbox', address: decodeEmail('billing@acme.dev') }
      ])
    })
  )

  expect(await json(chris, '/api/me')).toEqual({
    body: {
      apps: [],
      branding: courierCrow,
      email: 'chris@example.com',
      mailboxes: [
        { address: 'billing@acme.dev', state: 'archived', unreadCount: 1 },
        { address: 'hello@acme.dev', state: 'active', unreadCount: 1 }
      ],
      name: 'Chris'
    },
    status: 200
  })
})

test('the threads of a mailbox are listed for a person with access', async () => {
  const { hello, json } = await setup()

  expect(await json(sam, '/api/mailboxes/hello@acme.dev/threads')).toEqual({
    body: {
      nextCursor: null,
      threads: [
        {
          hasAttachments: expect.any(Boolean),
          id: hello.threadId,
          isArchived: false,
          isRead: false,
          lastMessageAt: '2026-11-23T09:00:00.000Z',
          mailbox: 'hello@acme.dev',
          messageCount: 1,
          participants: ['Stripe'],
          subject: 'Your receipt'
        }
      ]
    },
    status: 200
  })
})

test('the threads of every mailbox a person has access to are listed together, archived ones included', async () => {
  const { billing, hello, json } = await setup()

  await json(chris, `/api/threads/${billing.threadId}/flags`, {
    body: JSON.stringify({ isArchived: true }),
    headers: { 'content-type': 'application/json' },
    method: 'POST'
  })

  const listed = async (caller: Caller, path: string) => {
    const { body } = await json(caller, path)

    return (body as { threads: { id: string; isArchived: boolean; mailbox: string }[] }).threads
      .map(({ id, isArchived, mailbox }) => ({ id, isArchived, mailbox }))
      .sort((first, second) => first.mailbox.localeCompare(second.mailbox))
  }
  const billingThread = { id: billing.threadId, isArchived: true, mailbox: 'billing@acme.dev' }
  const helloThread = { id: hello.threadId, isArchived: false, mailbox: 'hello@acme.dev' }

  expect({
    chris: await listed(chris, '/api/threads'),
    sam: await listed(sam, '/api/threads'),
    searched: await listed(chris, '/api/threads?search=receipt'),
    unknown: await listed(chris, '/api/threads?search=zebra')
  }).toEqual({
    chris: [billingThread, helloThread],
    sam: [helloThread],
    searched: [helloThread],
    unknown: []
  })
})

test('the threads are listed for the percent-encoded address the web sends', async () => {
  const { hello, json } = await setup()
  const result = await json(sam, '/api/mailboxes/hello%40acme.dev/threads')

  expect({
    ids: (result.body as { threads: { id: string }[] }).threads.map(
      (thread) => thread.id
    ),
    status: result.status
  }).toEqual({ ids: [hello.threadId], status: 200 })
})

test('the mailbox address in the path is not case sensitive', async () => {
  const { json } = await setup()
  const result = await json(sam, '/api/mailboxes/Hello@Acme.dev/threads')

  expect(result.status).toEqual(200)
})

test('a person without access to the mailbox gets a 403 for its threads', async () => {
  const { json } = await setup()

  expect(await json(sam, '/api/mailboxes/billing@acme.dev/threads')).toEqual({
    body: { message: noAccessToBilling },
    status: 403
  })
})

test('a mailbox that does not exist answers like one without access', async () => {
  const { json } = await setup()

  expect(await json(sam, '/api/mailboxes/nobody@acme.dev/threads')).toEqual({
    body: {
      message:
        'You do not have access to nobody@acme.dev. Ask the owner to add you to that mailbox in mail.config.ts.'
    },
    status: 403
  })
})

test('the threads of an archived mailbox can still be read', async () => {
  const { json, run } = await setup()

  await run(
    Effect.gen(function* () {
      yield* (yield* DirectoryRepository).applyChanges([
        { _tag: 'ArchiveMailbox', address: decodeEmail('billing@acme.dev') }
      ])
    })
  )

  const result = await json(chris, '/api/mailboxes/billing@acme.dev/threads')

  expect(result.status).toEqual(200)
})

test('a thread is returned with its messages', async () => {
  const { billing, json } = await setup()
  const result = await json(chris, `/api/threads/${billing.threadId}`)

  expect(result).toEqual({
    body: {
      id: billing.threadId,
      isArchived: false,
      isRead: false,
      mailbox: 'billing@acme.dev',
      messages: [
        {
          attachments: [
            {
              contentType: 'application/pdf',
              filename: 'invoice.pdf',
              id: `${billing.messageId}-0`,
              sizeInBytes: 9
            }
          ],
          authentication: null,
          automatic: null,
          cc: [],
          createdAt: '2026-11-23T09:00:00.000Z',
          deliveryProblems: [],
          failureReason: null,
          from: { address: 'support@stripe.com', name: 'Stripe' },
          html: '<p>Your <b>invoice</b> is attached.</p>',
          id: billing.messageId,
          isOutcomeUncertain: false,
          isParsed: true,
          isTruncated: false,
          notice: null,
          queuedAt: null,
          replyTo: [],
          rfcMessageId: '<invoice-1@stripe.com>',
          sentAt: null,
          state: 'received',
          subject: 'Invoice attached',
          text: '',
          to: ['hello@acme.dev']
        }
      ],
      subject: 'Invoice attached'
    },
    status: 200
  })
})

test('a sent message says which recipient did not get it, to those who can read the thread', async () => {
  const { hello, json, run } = await setup()

  await run(
    Effect.gen(function* () {
      yield* (yield* ThreadRepository).saveMessage(
        {
          cc: [decodeEmail('ann@lee.co')],
          from: { address: decodeEmail('hello@acme.dev'), name: 'Chris' },
          id: 'sent-1' as MessageId,
          mailbox: decodeEmail('hello@acme.dev'),
          providerMessageId: '<sent-1@acme.dev>',
          sentAt: new Date('2026-12-26T10:00:00Z'),
          state: 'sent',
          subject: 'Re: Your receipt',
          text: 'Hi',
          threadId: hello.threadId,
          to: [decodeEmail('sam@lee.co')]
        },
        {
          attachments: [],
          authentication: null,
          createdBy: null,
          inReplyTo: null,
          rawKey: null,
          references: [],
          rfcMessageId: '<sent-1@acme.dev>'
        }
      )
      yield* (yield* DeliveryProblemQueries).record({
        detail: '550 5.1.1 User unknown',
        isPermanent: true,
        kind: 'bounced',
        occurredAt: '2026-12-26T10:00:05.000Z',
        providerMessageId: '<sent-1@acme.dev>',
        recipient: decodeEmail('Ann@lee.co')
      })
    })
  )

  const path = `/api/threads/${hello.threadId}`
  const { messages } = (await json(chris, path)).body as {
    messages: Record<string, unknown>[]
  }

  expect(
    messages.map((message) => ({
      deliveryProblems: message['deliveryProblems'],
      hasProviderId: 'providerMessageId' in message,
      id: message['id']
    }))
  ).toEqual([
    { deliveryProblems: [], hasProviderId: false, id: hello.messageId },
    {
      deliveryProblems: [
        {
          detail: '550 5.1.1 User unknown',
          isPermanent: true,
          kind: 'bounced',
          occurredAt: '2026-12-26T10:00:05.000Z',
          recipient: 'ann@lee.co'
        }
      ],
      hasProviderId: false,
      id: 'sent-1'
    }
  ])

  const refused = await json(stranger, path)

  expect(refused.status).toEqual(403)
  expect(JSON.stringify(refused.body)).not.toContain('ann@lee.co')
})

test('a failed message in a thread carries the same notice as the send answer', async () => {
  const { hello, json, run } = await setup()
  const cases: {
    isUncertain: boolean
    notice: string
    reason: string
    to?: string[]
  }[] = [
    {
      isUncertain: false,
      notice:
        'The message to sam@lee.co was not sent. Cloudflare blocks an address for a while after mail to it bounced or was marked as spam. Check the address. Retry works only after the block ends.',
      reason: 'an address is blocked by Cloudflare'
    },
    {
      isUncertain: false,
      notice:
        'The message to sam@lee.co and 1 more was not sent. One blocked address stops the message for everyone. Cloudflare blocks an address for a while after mail to it bounced or was marked as spam. Check the address. Retry works only after the block ends.',
      reason: 'an address is blocked by Cloudflare',
      to: ['sam@lee.co', 'kim@lee.co']
    },
    {
      isUncertain: false,
      notice:
        'The message to sam@lee.co was not sent: mailbox full. It is saved under Failed. Open it and choose Retry.',
      reason: 'mailbox full'
    },
    {
      isUncertain: false,
      notice:
        "Cloudflare's daily sending limit for this account is reached. The message is saved under Failed. Retry tomorrow, or ask Cloudflare to raise the limit.",
      reason: 'daily sending limit reached'
    },
    {
      isUncertain: false,
      notice:
        'Cloudflare is limiting how fast this account can send. The message is saved under Failed. Wait a minute and retry.',
      reason: 'sending rate limit reached'
    },
    {
      isUncertain: true,
      notice:
        'We could not confirm that the message to sam@lee.co was sent. Check with the recipient before sending it again.',
      reason: 'no answer'
    }
  ]

  for (const [index, { isUncertain, reason, to }] of cases.entries()) {
    await run(
      Effect.gen(function* () {
        yield* (yield* ThreadRepository).saveMessage(
          {
            cc: [],
            from: { address: decodeEmail('hello@acme.dev'), name: 'Chris' },
            id: `failed-${index}` as MessageId,
            mailbox: decodeEmail('hello@acme.dev'),
            reason,
            state: 'failed',
            subject: 'Re: Your receipt',
            text: 'Hi',
            threadId: hello.threadId,
            to: (to ?? ['sam@lee.co']).map((address) => decodeEmail(address))
          },
          {
            attachments: [],
            authentication: null,
            createdBy: null,
            inReplyTo: null,
            isOutcomeUncertain: isUncertain,
            rawKey: null,
            references: [],
            rfcMessageId: null
          }
        )
      })
    )
  }

  const result = await json(chris, `/api/threads/${hello.threadId}`)
  const messages = (
    result.body as { messages: { id: string; notice: string | null }[] }
  ).messages.map((message) => ({ id: message.id, notice: message.notice }))

  expect(messages).toEqual([
    { id: hello.messageId, notice: null },
    ...cases.map(({ notice }, index) => ({ id: `failed-${index}`, notice }))
  ])
})

test('a thread in a mailbox the person cannot open is a 403', async () => {
  const { billing, json } = await setup()

  expect(await json(sam, `/api/threads/${billing.threadId}`)).toEqual({
    body: { message: noAccessToBilling },
    status: 403
  })
})

test('a mailbox that is being purged does not exist for people', async () => {
  const { billing, json, run } = await setup()
  const unknown = (address: string) => ({
    body: {
      message: `You do not have access to ${address}. Ask the owner to add you to that mailbox in mail.config.ts.`
    },
    status: 403
  })

  await run(
    Effect.gen(function* () {
      const directory = yield* DirectoryRepository

      yield* directory.applyChanges([
        { _tag: 'ArchiveMailbox', address: decodeEmail('billing@acme.dev') }
      ])
      yield* directory.startPurge(decodeEmail('billing@acme.dev'))
    })
  )

  const me = await json(chris, '/api/me')

  expect((me.body as { mailboxes: unknown }).mailboxes).toEqual([
    { address: 'hello@acme.dev', state: 'active', unreadCount: 1 }
  ])
  expect([
    await json(chris, '/api/mailboxes/billing@acme.dev/threads'),
    await json(chris, `/api/threads/${billing.threadId}`),
    await json(chris, `/api/attachments/${billing.messageId}-0`),
    await json(chris, `/api/messages/${billing.messageId}/raw`)
  ]).toEqual([
    unknown('billing@acme.dev'),
    unknown('billing@acme.dev'),
    unknown('billing@acme.dev'),
    unknown('billing@acme.dev')
  ])
  expect(await json(chris, '/api/mailboxes/nobody@acme.dev/threads')).toEqual(
    unknown('nobody@acme.dev')
  )
})

test('a thread that does not exist is a 404', async () => {
  const { json } = await setup()

  expect(await json(chris, '/api/threads/nothing-here')).toEqual({
    body: { message: threadGone },
    status: 404
  })
})

test('the unread filter lists unread threads, and reading one drops it from the list and the count', async () => {
  const { hello, json } = await setup()
  const path = '/api/mailboxes/hello@acme.dev/threads?filter=unread'

  const before = await json(chris, path)
  const flagged = await json(chris, `/api/threads/${hello.threadId}/flags`, {
    body: JSON.stringify({ isRead: true }),
    headers: { 'content-type': 'application/json' },
    method: 'POST'
  })
  const after = await json(chris, path)
  const me = await json(chris, '/api/me')

  expect(before.body).toEqual({
    nextCursor: null,
    threads: [expect.objectContaining({ id: hello.threadId, isRead: false })]
  })
  expect(flagged).toEqual({ body: null, status: 204 })
  expect(after).toEqual({
    body: { nextCursor: null, threads: [] },
    status: 200
  })
  expect(me.body).toEqual({
    apps: [],
    branding: courierCrow,
    email: 'chris@example.com',
    mailboxes: [
      { address: 'billing@acme.dev', state: 'active', unreadCount: 1 },
      { address: 'hello@acme.dev', state: 'active', unreadCount: 0 }
    ],
    name: 'Chris'
  })
})

test('archiving a thread moves it to the archived filter', async () => {
  const { hello, json } = await setup()

  await json(chris, `/api/threads/${hello.threadId}/flags`, {
    body: JSON.stringify({ isArchived: true }),
    headers: { 'content-type': 'application/json' },
    method: 'POST'
  })

  const open = await json(chris, '/api/mailboxes/hello@acme.dev/threads')
  const archived = await json(
    chris,
    '/api/mailboxes/hello@acme.dev/threads?filter=archived'
  )

  expect(open.body).toEqual({ nextCursor: null, threads: [] })
  expect(archived.body).toEqual({
    nextCursor: null,
    threads: [expect.objectContaining({ id: hello.threadId })]
  })
})

test('changing flags in a mailbox without access is a 403 and changes nothing', async () => {
  const { billing, json } = await setup()

  const denied = await json(sam, `/api/threads/${billing.threadId}/flags`, {
    body: JSON.stringify({ isRead: true }),
    headers: { 'content-type': 'application/json' },
    method: 'POST'
  })
  const thread = await json(chris, `/api/threads/${billing.threadId}`)

  expect(denied).toEqual({ body: { message: noAccessToBilling }, status: 403 })
  expect(thread.body).toEqual(expect.objectContaining({ isRead: false }))
})

test('changing flags of a thread that does not exist is a 404', async () => {
  const { json } = await setup()

  expect(
    await json(chris, '/api/threads/nothing-here/flags', {
      body: JSON.stringify({ isRead: true }),
      headers: { 'content-type': 'application/json' },
      method: 'POST'
    })
  ).toEqual({ body: { message: threadGone }, status: 404 })
})

test('search finds threads by what the messages say, an empty search finds all', async () => {
  const { hello, json, run } = await setup()

  await run(seedMail('same-subject', 'hello@acme.dev'))

  const found = await json(chris, '/api/mailboxes/hello@acme.dev/threads?search=payment')
  const nothing = await json(chris, '/api/mailboxes/hello@acme.dev/threads?search=zebra')
  const blank = await json(chris, '/api/mailboxes/hello@acme.dev/threads?search=')

  expect(found.body).toEqual({
    nextCursor: null,
    threads: [expect.objectContaining({ id: hello.threadId })]
  })
  expect(nothing.body).toEqual({ nextCursor: null, threads: [] })
  expect((blank.body as { threads: unknown[] }).threads.length).toBeGreaterThan(1)
})

test('long lists come in pages of 50 with a cursor', async () => {
  const { json, run } = await setup()

  for (let index = 0; index < 50; index += 1) {
    await run(seedMail('no-message-id', 'hello@acme.dev'))
  }

  const first = await json(chris, '/api/mailboxes/hello@acme.dev/threads')
  const firstBody = first.body as {
    nextCursor: string
    threads: { id: string }[]
  }
  const second = await json(
    chris,
    `/api/mailboxes/hello@acme.dev/threads?cursor=${encodeURIComponent(firstBody.nextCursor)}`
  )
  const secondBody = second.body as { nextCursor: null; threads: { id: string }[] }

  expect(firstBody.threads.length).toEqual(50)
  expect(secondBody.nextCursor).toEqual(null)
  expect(secondBody.threads.length).toEqual(1)
  expect(
    firstBody.threads.some((thread) => thread.id === secondBody.threads[0]?.id)
  ).toEqual(false)
})

test('a filter that does not exist is a 400 with a message', async () => {
  const { json } = await setup()

  expect(
    await json(chris, '/api/mailboxes/hello@acme.dev/threads?filter=all')
  ).toEqual({
    body: {
      message: 'That request is not valid. Check the address and try again.'
    },
    status: 400
  })
})

test('flags that are not booleans are a 400 with a message', async () => {
  const { hello, json } = await setup()

  expect(
    await json(chris, `/api/threads/${hello.threadId}/flags`, {
      body: JSON.stringify({ isRead: 'yes' }),
      headers: { 'content-type': 'application/json' },
      method: 'POST'
    })
  ).toEqual({
    body: {
      message: 'That request is not valid. Check the address and try again.'
    },
    status: 400
  })
})

test('signing keys that cannot be loaded answer 500 with the generic message', async () => {
  const { handlerFor } = await setup()
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll('=', '')
  const token = `${encode({ alg: 'RS256', kid: 'k' })}.${encode({})}.c2ln`
  const identity = IdentityAccessWithKeys({
    audience: 'audience',
    deployClientId: 'deploy',
    teamDomain: 'acme.cloudflareaccess.com'
  }).pipe(
    Layer.provide(DirectoryRepository.layer.pipe(Layer.provide(TestDatabase))),
    Layer.orDie,
    Layer.provide(
      Layer.succeed(
        AccessKeys,
        AccessKeys.of({
          fetch: () =>
            Effect.fail(new AccessKeysUnavailable({ message: 'secret detail' }))
        })
      )
    )
  )
  const logs: unknown[] = []
  const response = await handlerFor(identity, (same) => same, logs)(
    new Request('https://mail.acme.dev/api/me', {
      headers: { 'cf-access-jwt-assertion': token }
    })
  )

  expect({ body: await response.json(), status: response.status }).toEqual({
    body: { message: 'Something went wrong on our side. Try again in a moment.' },
    status: 500
  })
  expect(logs.length).toEqual(1)
})

const paths = [
  '/api/me',
  '/api/mailboxes/hello@acme.dev/threads',
  '/api/threads',
  '/api/threads/any',
  '/api/attachments/any',
  '/api/domains/acme.dev/icon',
  '/api/messages/any/raw'
]

test('every endpoint answers 401 to a request that is not signed in', async () => {
  const { handlerFor } = await setup()
  const handler = handlerFor(notSignedIn)

  for (const path of paths) {
    const response = await handler(new Request(`https://mail.acme.dev${path}`))

    expect({ body: await response.json(), path, status: response.status }).toEqual({
      body: { message: 'Sign in to continue.' },
      path,
      status: 401
    })
  }
})

test('every endpoint turns the deploy command and sending apps away with a 403', async () => {
  const { handlerFor } = await setup()

  for (const caller of [
    { _tag: 'DeployClient' as const },
    { _tag: 'SendingApp' as const, name: 'shop' }
  ]) {
    const handler = handlerFor(caller)

    for (const path of paths) {
      const response = await handler(new Request(`https://mail.acme.dev${path}`))

      expect({
        body: await response.json(),
        caller: caller._tag,
        path,
        status: response.status
      }).toEqual({
        body: { message: 'These endpoints are for people.' },
        caller: caller._tag,
        path,
        status: 403
      })
    }
  }
})

test('a person who is not listed under people gets a 403 on every endpoint', async () => {
  const { handlerFor } = await setup()
  const handler = handlerFor(stranger)

  for (const path of paths) {
    const response = await handler(new Request(`https://mail.acme.dev${path}`))

    expect({ body: await response.json(), path, status: response.status }).toEqual({
      body: {
        message:
          'chris@other.com is not listed under people in mail.config.ts. Ask the owner to add you.'
      },
      path,
      status: 403
    })
  }
})

test('a person who lost their access to every mailbox sees an empty list', async () => {
  const { json, run } = await setup()

  await run(
    Effect.gen(function* () {
      yield* (yield* DirectoryRepository).applyChanges([
        {
          _tag: 'RevokeAccess',
          mailbox: decodeEmail('hello@acme.dev'),
          person: sam.email
        }
      ])
    })
  )

  expect(await json(sam, '/api/me')).toEqual({
    body: { apps: [], branding: courierCrow, email: 'sam@example.com', mailboxes: [], name: 'Sam' },
    status: 200
  })
})

test('the icon of a domain is given to a person with a mailbox there, and nothing else is asked', async () => {
  const { handlerFor } = await setup()
  const asked: string[] = []
  const answer = async (icon: string | null, domain: string) => {
    const handler = handlerFor(chris, (context) =>
      Context.add(context, FindSiteIcon, async (name) => {
        asked.push(name)

        return icon === null
          ? null
          : { body: new TextEncoder().encode(icon), contentType: 'image/svg+xml' }
      })
    )
    const response = await handler(new Request(`https://mail.acme.dev/api/domains/${domain}/icon`))

    return {
      body: await response.text(),
      cacheControl: response.headers.get('cache-control'),
      contentSecurityPolicy: response.headers.get('content-security-policy'),
      contentType: response.headers.get('content-type'),
      status: response.status
    }
  }

  expect([
    await answer('<svg/>', 'ACME.dev'),
    await answer(null, 'acme.dev'),
    (await answer('<svg/>', 'elsewhere.example')).status,
    (await answer('<svg/>', 'dev')).status
  ]).toEqual([
    {
      body: '<svg/>',
      cacheControl: 'private, max-age=86400',
      contentSecurityPolicy: 'sandbox',
      contentType: 'image/svg+xml',
      status: 200
    },
    {
      body: '{"message":"The website of acme.dev has no icon."}',
      cacheControl: 'private, max-age=3600',
      contentSecurityPolicy: 'sandbox',
      contentType: 'application/json',
      status: 404
    },
    404,
    404
  ])
  expect(asked).toEqual(['acme.dev', 'acme.dev'])
})

test('an attachment downloads with the stored type and headers that keep it from running', async () => {
  const { billing, call } = await setup()
  const response = await call(
    chris,
    `/api/attachments/${billing.messageId}-0`
  )

  expect({
    body: new TextDecoder().decode(await response.arrayBuffer()),
    cacheControl: response.headers.get('cache-control'),
    contentDisposition: response.headers.get('content-disposition'),
    contentSecurityPolicy: response.headers.get('content-security-policy'),
    contentType: response.headers.get('content-type'),
    nosniff: response.headers.get('x-content-type-options'),
    status: response.status
  }).toEqual({
    body: 'Hello PDF',
    cacheControl: 'private, no-store',
    contentDisposition:
      'attachment; filename="invoice.pdf"; filename*=UTF-8\'\'invoice.pdf',
    contentSecurityPolicy: 'sandbox',
    contentType: 'application/pdf',
    nosniff: 'nosniff',
    status: 200
  })
})

test('an attachment in a mailbox the person cannot open is a 403', async () => {
  const { billing, json } = await setup()

  expect(await json(sam, `/api/attachments/${billing.messageId}-0`)).toEqual({
    body: { message: noAccessToBilling },
    status: 403
  })
})

test('an attachment that does not exist is a 404', async () => {
  const { json } = await setup()

  expect(await json(chris, '/api/attachments/nothing-here')).toEqual({
    body: { message: 'This file is no longer available.' },
    status: 404
  })
})

test('an attachment whose stored file is gone is a 404', async () => {
  const { billing, json, run } = await setup()

  await run(
    Effect.gen(function* () {
      yield* (yield* RawMailStore).deleteByPrefix('attachments/', 1000)
    })
  )

  expect(await json(chris, `/api/attachments/${billing.messageId}-0`)).toEqual({
    body: { message: 'This file is no longer available.' },
    status: 404
  })
})

test('a file name with quotes, new lines and non-ASCII letters cannot break the header', async () => {
  const { call, run } = await setup()
  const filename = 'a"b\r\nSet-Cookie: x=1ñ\u{1f600}.html'

  await run(
    Effect.gen(function* () {
      const store = yield* RawMailStore
      const threads = yield* ThreadRepository

      yield* store.put('attachments/hello@acme.dev/odd/0', new TextEncoder().encode('<script>alert(1)</script>'))
      yield* threads.saveMessage(
        {
          cc: [],
          from: { address: decodeEmail('support@stripe.com'), name: null },
          html: null,
          id: 'odd-message' as MessageId,
          isParsed: true,
          mailbox: decodeEmail('hello@acme.dev'),
          receivedAt: new Date('2026-11-23T11:00:00Z'),
          state: 'received',
          subject: 'Odd file',
          text: 'See the file.',
          threadId: 'odd-thread' as ThreadId,
          to: [decodeEmail('hello@acme.dev')]
        },
        {
          attachments: [
            {
              contentType: 'text/html; charset=utf-8\r\nX-Evil: 1',
              filename,
              id: 'odd-attachment',
              sizeInBytes: 25,
              storageKey: 'attachments/hello@acme.dev/odd/0'
            }
          ],
          authentication: null,
          createdBy: null,
          inReplyTo: null,
          rawKey: null,
          references: [],
          rfcMessageId: 'odd@stripe.com'
        }
      )
    })
  )

  const response = await call(sam, '/api/attachments/odd-attachment')
  const disposition = response.headers.get('content-disposition') ?? ''

  expect({
    contentType: response.headers.get('content-type'),
    disposition,
    evil: response.headers.get('x-evil'),
    setCookie: response.headers.get('set-cookie'),
    sandbox: response.headers.get('content-security-policy'),
    status: response.status
  }).toEqual({
    contentType: 'text/html',
    disposition:
      'attachment; filename="a_b__Set-Cookie: x=1___.html"; filename*=UTF-8\'\'a%22b%0D%0ASet-Cookie%3A%20x%3D1%C3%B1%F0%9F%98%80.html',
    evil: null,
    sandbox: 'sandbox',
    setCookie: null,
    status: 200
  })
})

test('contentDisposition always gives a one line ASCII name and the encoded name', () => {
  expect(contentDisposition('')).toEqual(
    'attachment; filename="attachment"; filename*=UTF-8\'\'attachment'
  )
  expect(contentDisposition('100%.txt')).toEqual(
    'attachment; filename="100_.txt"; filename*=UTF-8\'\'100%25.txt'
  )
  expect(contentDisposition("it's (a) *file*.txt")).toEqual(
    'attachment; filename="it\'s (a) *file*.txt"; filename*=UTF-8\'\'it%27s%20%28a%29%20%2Afile%2A.txt'
  )
})

test('the raw message downloads as stored', async () => {
  const { call, hello } = await setup()
  const expected = new Uint8Array(
    await Bun.file(
      new URL('../receiving/fixtures/plain.eml', import.meta.url)
    ).arrayBuffer()
  )
  const messages = await call(chris, `/api/threads/${hello.threadId}`)
  const thread = (await messages.json()) as { messages: { id: string }[] }
  const response = await call(
    chris,
    `/api/messages/${thread.messages[0]?.id}/raw`
  )

  expect({
    bytes: new Uint8Array(await response.arrayBuffer()),
    contentDisposition: response.headers.get('content-disposition'),
    contentType: response.headers.get('content-type'),
    nosniff: response.headers.get('x-content-type-options'),
    status: response.status
  }).toEqual({
    bytes: expected,
    contentDisposition:
      'attachment; filename="message.eml"; filename*=UTF-8\'\'message.eml',
    contentType: 'message/rfc822',
    nosniff: 'nosniff',
    status: 200
  })
})

test('a raw message in a mailbox the person cannot open is a 403', async () => {
  const { billing, json } = await setup()

  expect(await json(sam, `/api/messages/${billing.messageId}/raw`)).toEqual({
    body: { message: noAccessToBilling },
    status: 403
  })
})

test('a raw message that does not exist is a 404', async () => {
  const { json } = await setup()

  expect(await json(chris, '/api/messages/nothing-here/raw')).toEqual({
    body: {
      message:
        'This message no longer exists. Go back to the mailbox and refresh.'
    },
    status: 404
  })
})

test('a raw message whose stored file is gone is a 404', async () => {
  const { billing, json, run } = await setup()

  await run(
    Effect.gen(function* () {
      yield* (yield* RawMailStore).deleteByPrefix('raw/', 1000)
    })
  )

  expect(await json(chris, `/api/messages/${billing.messageId}/raw`)).toEqual({
    body: { message: 'This file is no longer available.' },
    status: 404
  })
})

test('a database failure answers 500 with a message that tells nothing about it', async () => {
  const { handlerFor } = await setup()
  const failing = handlerFor(chris, (context) =>
    Context.add(
      context,
      ThreadRepository,
      ThreadRepository.of({
        ...Context.get(context, ThreadRepository),
        listThreads: () =>
          Effect.fail(new DatabaseTimeout({ operation: 'secret-operation' }))
      })
    )
  )
  const response = await failing(
    new Request('https://mail.acme.dev/api/mailboxes/hello@acme.dev/threads')
  )

  expect({ body: await response.json(), status: response.status }).toEqual({
    body: {
      message: 'Something went wrong on our side. Try again in a moment.'
    },
    status: 500
  })
})

test('an SQL failure and a thrown error answer the same way', async () => {
  const { handlerFor } = await setup()
  const failing = handlerFor(chris, (context) =>
    Context.add(
      context,
      ReadingQueries,
      ReadingQueries.of({
        ...Context.get(context, ReadingQueries),
        mailboxesOf: () =>
          Effect.fail(
            new SqlError({
              reason: new UnknownError({ cause: 'no such table: secrets' })
            })
          )
      })
    )
  )
  const throwing = handlerFor(chris, (context) =>
    Context.add(
      context,
      ReadingQueries,
      ReadingQueries.of({
        ...Context.get(context, ReadingQueries),
        mailboxesOf: () => Effect.die(new Error('secret defect'))
      })
    )
  )

  for (const handler of [failing, throwing]) {
    const response = await handler(new Request('https://mail.acme.dev/api/me'))

    expect({ body: await response.json(), status: response.status }).toEqual({
      body: {
        message: 'Something went wrong on our side. Try again in a moment.'
      },
      status: 500
    })
  }
})

test('a storage failure answers 500 with the same message', async () => {
  const { billing, handlerFor } = await setup()
  const failing = handlerFor(chris, (context) =>
    Context.add(
      context,
      RawMailStore,
      RawMailStore.of({
        ...Context.get(context, RawMailStore),
        get: () => Effect.fail(new StorageError({ message: 'bucket secret' }))
      })
    )
  )
  const response = await failing(
    new Request(`https://mail.acme.dev/api/attachments/${billing.messageId}-0`)
  )

  expect({ body: await response.json(), status: response.status }).toEqual({
    body: { message: 'Something went wrong on our side. Try again in a moment.' },
    status: 500
  })
})
