import { expect, test } from 'bun:test'
import {
  CurrentState,
  desiredState,
  EmailAddress,
  exampleConfig,
  planChanges,
  queueDraft,
  validateMailConfig
} from '@couriercrow/core'
import { Context, Effect, Fiber, Layer, Logger, Schema, Scope } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { TestClock } from 'effect/testing'

import { DatabaseTimeout } from '../database/database-timeout'
import { DeliveryProblemQueries } from '../database/delivery-problem-queries'
import { DirectoryRepository } from '../database/directory-repository'
import { ReadingQueries } from '../database/reading-queries'
import { SendingQueries } from '../database/sending-queries'
import { seedExampleDirectory, TestDatabase } from '../database/test-database'
import { ThreadRepository } from '../database/thread-repository'
import { TransactionalQueries } from '../database/transactional-queries'
import type { Caller } from '../identity/identity'
import { receiveMail } from '../receiving/receive-mail'
import { RawMailStore, RawMailStoreMemory } from '../storage/raw-mail-store'
import { IdentityFixed } from '../testing/identity-fixed'
import { OutreachServices } from '../testing/outreach-services'
import { seedMail } from '../testing/seed-mail'
import { makeWebHandler } from '../web-handler'
import type { ApiServices } from '../web-handler'
import { claimAndDeliver } from './deliver-mail'
import { SeriesServicesWithoutKey } from '../testing/series-services'
import { MailSenderRecording, SentMailLog } from './mail-sender'
import { contentOf } from './outgoing-message'

const decodeEmail = Schema.decodeUnknownSync(EmailAddress)

const chris: Caller = { _tag: 'Person', email: decodeEmail('chris@example.com') }
const sam: Caller = { _tag: 'Person', email: decodeEmail('sam@example.com') }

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
type Queries = Parameters<typeof SendingQueries.of>[0]
type Threads = Parameters<typeof ThreadRepository.of>[0]

const noAccessToBilling =
  'You do not have access to billing@acme.dev. Ask the owner to add you to that mailbox in mail.config.ts.'

interface MessageRow {
  failure_reason: string | null
  rfc_message_id: string | null
  state: string
  thread_id: string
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

  await run(seedExampleDirectory)

  // Lets a test change what the handlers see as the sending queries, for
  // example to make something happen between two of their calls.
  let wrapQueries = (real: Queries): Queries => real

  function useQueries(wrap: (real: Queries) => Queries) {
    wrapQueries = wrap
  }

  let wrapThreads = (real: Threads): Threads => real

  function useThreads(wrap: (real: Threads) => Threads) {
    wrapThreads = wrap
  }

  function call(caller: Caller, path: string, init?: RequestInit) {
    const base = context as Context.Context<Base>
    const services = Layer.merge(
      Layer.succeedContext(
        base.pipe(
          Context.add(
            SendingQueries,
            wrapQueries(Context.get(base, SendingQueries))
          ),
          Context.add(
            ThreadRepository,
            wrapThreads(Context.get(base, ThreadRepository))
          )
        )
      ),
      Layer.merge(
        IdentityFixed(caller),
        // Logs are not what these tests look at.
        Logger.layer([Logger.make(() => undefined)])
      )
    ) as Layer.Layer<ApiServices>

    return makeWebHandler(services).handler(
      new Request(`https://mail.acme.dev${path}`, init)
    )
  }

  async function json(
    caller: Caller,
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ body: Record<string, unknown>; status: number }> {
    const response = await call(caller, path, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
      method
    })
    const text = await response.text()

    return { body: text === '' ? null : JSON.parse(text), status: response.status }
  }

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

  const archive = (address: string) =>
    run(
      Effect.gen(function* () {
        yield* (yield* DirectoryRepository).applyChanges([
          { _tag: 'ArchiveMailbox', address: decodeEmail(address) }
        ])
      })
    )

  // Columns the other helpers leave out.
  const columns = () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient

        return yield* sql<{
          created_by: string | null
          from_name: string | null
          outcome_uncertain: number
          subject: string
        }>`
          SELECT created_by, from_name, outcome_uncertain, subject FROM messages
          ORDER BY sequence
        `
      })
    )

  const rows = () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient

        return yield* sql<MessageRow>`
          SELECT state, rfc_message_id, failure_reason, thread_id FROM messages
          ORDER BY sequence
        `
      })
    )

  function draft(overrides: Record<string, unknown> = {}) {
    return {
      attachmentIds: [],
      cc: [],
      subject: 'Hello there',
      text: 'Hi Sam',
      to: ['sam@lee.co'],
      ...overrides
    }
  }

  // A draft written by the caller, and the id it got.
  async function writeDraft(
    caller: Caller,
    mailbox: string,
    overrides: Record<string, unknown> = {}
  ) {
    const result = await json(
      caller,
      'POST',
      `/api/mailboxes/${mailbox}/drafts`,
      draft(overrides)
    )

    expect(result.status).toEqual(200)

    return result.body as { id: string; threadId: string }
  }

  return {
    archive,
    call,
    columns,
    draft,
    duringSend,
    failWith,
    json,
    rows,
    run,
    sent,
    useQueries,
    useThreads,
    writeDraft
  }
}

test('Chris sends a new message from hello@acme.dev', async () => {
  const { json, rows, sent, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')
  const result = await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect(result.status).toEqual(200)
  expect(result.body).toEqual({
    attachments: [],
    cc: [],
    createdAt: expect.any(String),
    failureReason: null,
    from: { address: 'hello@acme.dev', name: 'Chris' },
    id: written.id,
    isOutcomeUncertain: false,
    notice: null,
    queuedAt: expect.any(String),
    rfcMessageId: '<recorded-1@recording.test>',
    sentAt: expect.any(String),
    state: 'sent',
    subject: 'Hello there',
    text: 'Hi Sam',
    threadId: written.threadId,
    to: ['sam@lee.co']
  })
  expect<unknown>(await sent()).toEqual([
    {
      attachments: [],
      cc: [],
      from: { address: 'hello@acme.dev', name: 'Chris' },
      inReplyTo: null,
      references: [],
      subject: 'Hello there',
      text: 'Hi Sam',
      to: ['sam@lee.co']
    }
  ])
  expect(await rows()).toEqual([
    {
      failure_reason: null,
      rfc_message_id: '<recorded-1@recording.test>',
      state: 'sent',
      thread_id: written.threadId
    }
  ])

  const listed = await json(chris, 'GET', '/api/mailboxes/hello@acme.dev/threads')

  expect(listed.body).toEqual({
    nextCursor: null,
    threads: [
      {
        hasAttachments: false,
        id: written.threadId,
        isArchived: false,
        isRead: true,
        lastMessageAt: expect.any(String),
        mailbox: 'hello@acme.dev',
        messageCount: 1,
        participants: ['Chris'],
        subject: 'Hello there'
      }
    ]
  })
})

test('a reply carries the threading headers and joins the thread', async () => {
  const { json, rows, run, sent, writeDraft } = await setup()
  const first = await run(seedMail('plain', 'hello@acme.dev'))
  const second = await run(seedMail('reply', 'hello@acme.dev'))

  if (first._tag !== 'Stored' || second._tag !== 'Stored') {
    throw new Error('The test mail was not stored.')
  }

  const written = await writeDraft(sam, 'hello@acme.dev', {
    replyToMessageId: second.messageId,
    subject: '',
    to: []
  })

  expect(written.threadId).toEqual(first.threadId)

  const result = await json(sam, 'POST', `/api/drafts/${written.id}/send`)

  expect(result.body).toEqual(
    expect.objectContaining({
      from: { address: 'hello@acme.dev', name: 'Sam' },
      state: 'sent',
      subject: 'Re: Your receipt',
      to: ['support@stripe.com']
    })
  )
  expect<unknown>(await sent()).toEqual([
    {
      attachments: [],
      cc: [],
      from: { address: 'hello@acme.dev', name: 'Sam' },
      inReplyTo: '<receipt-2@stripe.com>',
      references: ['<receipt-1@stripe.com>', '<receipt-2@stripe.com>'],
      subject: 'Re: Your receipt',
      text: 'Hi Sam',
      to: ['support@stripe.com']
    }
  ])
  expect((await rows()).map((row) => row.thread_id)).toEqual([
    first.threadId,
    first.threadId,
    first.threadId
  ])
})

test('a reply goes to the first Reply-To address, not to From', async () => {
  const { run, writeDraft } = await setup()
  const raw = new TextEncoder().encode(
    [
      'From: noreply@forms.example',
      'To: hello@acme.dev',
      'Reply-To: Customer <customer@example.com>, other@example.com',
      'Subject: Contact form',
      'Message-ID: <form-1@forms.example>',
      '',
      'Hello',
      ''
    ].join('\r\n')
  )
  const received = await run(
    receiveMail({
      raw,
      receivedAt: new Date('2026-11-23T09:00:00Z'),
      recipient: 'hello@acme.dev',
      sender: 'noreply@forms.example',
      trustedAuthenticationHost: null
    })
  )

  if (received._tag !== 'Stored') {
    throw new Error('The test mail was not stored.')
  }

  const written = await writeDraft(chris, 'hello@acme.dev', {
    replyToMessageId: received.messageId,
    subject: '',
    to: []
  })

  expect<unknown>(written).toEqual(
    expect.objectContaining({ to: ['customer@example.com'] })
  )
})

test('an inbound reply to a sent message lands in the same thread', async () => {
  const { json, run, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')

  await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  const raw = new TextEncoder().encode(
    [
      'From: Sam <sam@lee.co>',
      'To: hello@acme.dev',
      'Subject: Re: Hello there',
      'Message-ID: <answer-1@lee.co>',
      'In-Reply-To: <recorded-1@recording.test>',
      'References: <recorded-1@recording.test>',
      'Date: Mon, 23 Nov 2026 11:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Thanks.'
    ].join('\r\n')
  )
  const outcome = await run(
    receiveMail({
      raw,
      receivedAt: new Date('2026-11-23T11:00:00Z'),
      recipient: 'hello@acme.dev',
      sender: 'sam@lee.co',
      trustedAuthenticationHost: null
    })
  )

  expect<unknown>(outcome).toEqual({
    _tag: 'Stored',
    messageId: expect.any(String),
    threadId: written.threadId
  })
})

test('a person without access cannot draft from the mailbox', async () => {
  const { json } = await setup()

  expect(
    await json(sam, 'POST', '/api/mailboxes/billing@acme.dev/drafts', {
      attachmentIds: [],
      cc: [],
      subject: 'Hi',
      text: 'Hi',
      to: ['x@y.co']
    })
  ).toEqual({ body: { message: noAccessToBilling }, status: 403 })
})

test('pressing Send twice calls the sender once and answers the same message', async () => {
  const { json, sent, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')
  const first = await json(chris, 'POST', `/api/drafts/${written.id}/send`)
  const second = await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect((await sent()).length).toEqual(1)
  expect(second).toEqual(first)
  expect(first.body.state).toEqual('sent')
})

test('two sends at the same moment call the sender once', async () => {
  const { json, sent, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')

  await Promise.all([
    json(chris, 'POST', `/api/drafts/${written.id}/send`),
    json(chris, 'POST', `/api/drafts/${written.id}/send`)
  ])

  expect((await sent()).length).toEqual(1)
})

test('a failed send is saved as failed with the reason and can be retried', async () => {
  const { failWith, json, rows, sent, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')

  await failWith('mailbox full')

  const failed = await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect(failed.status).toEqual(200)
  expect(failed.body).toEqual(
    expect.objectContaining({
      failureReason: 'mailbox full',
      notice:
        'The message to sam@lee.co was not sent: mailbox full. It is saved under Failed. Open it and choose Retry.',
      state: 'failed'
    })
  )
  expect(await rows()).toEqual([
    {
      failure_reason: 'mailbox full',
      rfc_message_id: null,
      state: 'failed',
      thread_id: written.threadId
    }
  ])
  expect(await sent()).toEqual([])

  await failWith(null)

  const retried = await json(chris, 'POST', `/api/messages/${written.id}/retry`)

  expect(retried.body).toEqual(
    expect.objectContaining({
      failureReason: null,
      notice: null,
      rfcMessageId: '<recorded-1@recording.test>',
      state: 'sent'
    })
  )
  expect((await sent()).length).toEqual(1)

  expect(
    await json(chris, 'POST', `/api/messages/${written.id}/retry`)
  ).toEqual({ body: { message: 'This message was already sent.' }, status: 409 })
})

test('a failure with several recipients names the first and counts the others', async () => {
  const { failWith, json, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev', {
    cc: ['c@lee.co'],
    to: ['sam@lee.co', 'ann@lee.co']
  })

  await failWith('mailbox full')

  const failed = await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect(failed.body.notice).toEqual(
    'The message to sam@lee.co and 2 more was not sent: mailbox full. It is saved under Failed. Open it and choose Retry.'
  )
})

test('62 recipients are refused and the sender is not called', async () => {
  const { draft, json, sent } = await setup()
  const recipients = Array.from({ length: 62 }, (unused, index) => `p${index}@lee.co`)

  expect(
    await json(
      chris,
      'POST',
      '/api/mailboxes/hello@acme.dev/drafts',
      draft({ cc: recipients.slice(50), to: recipients.slice(0, 50) })
    )
  ).toEqual({
    body: {
      message:
        'This message has 62 recipients. The limit is 50. Remove some recipients or send it in two parts.'
    },
    status: 422
  })
  expect(await sent()).toEqual([])
})

test('the daily sending limit is saved as failed with the limit message', async () => {
  const { failWith, json, rows, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')

  await failWith('daily sending limit reached')

  const result = await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect(result.body).toEqual(
    expect.objectContaining({
      notice:
        "Cloudflare's daily sending limit for this account is reached. The message is saved under Failed. Retry tomorrow, or ask Cloudflare to raise the limit.",
      state: 'failed'
    })
  )
  expect((await rows()).map((row) => row.state)).toEqual(['failed'])
})

test('a draft without recipients is refused', async () => {
  const { json, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev', { to: [] })

  expect(
    await json(chris, 'POST', `/api/drafts/${written.id}/send`)
  ).toEqual({
    body: { message: 'Add at least one recipient before sending.' },
    status: 422
  })
})

test('an address that is not valid is refused, and duplicates are removed', async () => {
  const { draft, json, writeDraft } = await setup()

  expect(
    await json(
      chris,
      'POST',
      '/api/mailboxes/hello@acme.dev/drafts',
      draft({ to: ['sam@lee.co', 'nope'] })
    )
  ).toEqual({
    body: {
      message: '"nope" is not a valid email address. Check it and try again.'
    },
    status: 422
  })

  const written = await writeDraft(chris, 'hello@acme.dev', {
    cc: ['SAM@lee.co', 'ann@lee.co', 'ann@lee.co'],
    to: ['sam@lee.co', 'Sam@lee.co']
  })
  const result = await json(chris, 'PUT', `/api/drafts/${written.id}`, draft())

  expect(result.body).toEqual(
    expect.objectContaining({ cc: [], to: ['sam@lee.co'] })
  )
})

test('a draft can be edited until it is sent', async () => {
  const { draft, json, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')
  const edited = await json(
    chris,
    'PUT',
    `/api/drafts/${written.id}`,
    draft({ subject: 'New subject', text: 'New text' })
  )

  expect(edited.body).toEqual(
    expect.objectContaining({
      state: 'draft',
      subject: 'New subject',
      text: 'New text'
    })
  )

  await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect(
    await json(chris, 'PUT', `/api/drafts/${written.id}`, draft())
  ).toEqual({
    body: {
      message: 'This message was already sent and can no longer be edited.'
    },
    status: 409
  })
})

test('a draft that does not exist is a 404, and one in another mailbox a 403', async () => {
  const { json, writeDraft } = await setup()
  const billing = await writeDraft(chris, 'billing@acme.dev')

  expect(await json(chris, 'POST', '/api/drafts/nothing/send')).toEqual({
    body: { message: 'This draft no longer exists.' },
    status: 404
  })
  expect(await json(sam, 'POST', `/api/drafts/${billing.id}/send`)).toEqual({
    body: { message: noAccessToBilling },
    status: 403
  })
  expect(await json(sam, 'POST', `/api/messages/${billing.id}/retry`)).toEqual({
    body: { message: noAccessToBilling },
    status: 403
  })
})

test('a reply can only be written from the mailbox that received the message', async () => {
  const { json, run } = await setup()
  const received = await run(seedMail('plain', 'hello@acme.dev'))

  if (received._tag !== 'Stored') {
    throw new Error('The test mail was not stored.')
  }

  expect(
    await json(chris, 'POST', '/api/mailboxes/billing@acme.dev/drafts', {
      attachmentIds: [],
      cc: [],
      replyToMessageId: received.messageId,
      subject: '',
      text: 'Hi',
      to: []
    })
  ).toEqual({
    body: {
      message: 'You can only reply from the mailbox that received the message.'
    },
    status: 422
  })
})

test('a reply to a draft or a failed message is refused, and nothing is written', async () => {
  const { failWith, json, rows, writeDraft } = await setup()
  const draft = await writeDraft(chris, 'hello@acme.dev')
  const failed = await writeDraft(chris, 'hello@acme.dev')

  await failWith('mailbox full')
  await json(chris, 'POST', `/api/drafts/${failed.id}/send`)

  const replyTo = (id: string) =>
    json(chris, 'POST', '/api/mailboxes/hello@acme.dev/drafts', {
      attachmentIds: [],
      cc: [],
      replyToMessageId: id,
      subject: '',
      text: 'Hi',
      to: []
    })
  const refused = {
    body: {
      message: 'You can only reply to a message that was received or sent.'
    },
    status: 422
  }

  expect(await replyTo(draft.id)).toEqual(refused)
  expect(await replyTo(failed.id)).toEqual(refused)
  expect((await rows()).map((row) => row.state)).toEqual(['draft', 'failed'])
})

test('an uploaded attachment is sent with the message', async () => {
  const { call, json, run, sent, writeDraft } = await setup()
  const upload = await call(
    chris,
    '/api/mailboxes/hello@acme.dev/attachments?filename=notes.txt',
    {
      body: new TextEncoder().encode('hello file'),
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      method: 'POST'
    }
  )
  const { id } = (await upload.json()) as { id: string }

  expect(upload.status).toEqual(200)

  const stored = await run(
    Effect.gen(function* () {
      return yield* (yield* RawMailStore).get(
        `attachments/hello@acme.dev/uploads/${id}`
      )
    })
  )

  expect(stored._tag).toEqual('Some')

  const written = await writeDraft(chris, 'hello@acme.dev', {
    attachmentIds: [id]
  })
  const result = await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect(result.body.attachments).toEqual([
    { contentType: 'text/plain', filename: 'notes.txt', id, sizeInBytes: 10 }
  ])

  const mails = await sent()

  expect(mails.length).toEqual(1)
  expect(
    mails[0]?.attachments.map((file) => ({
      content: new TextDecoder().decode(file.content),
      contentType: file.contentType,
      filename: file.filename
    }))
  ).toEqual([
    { content: 'hello file', contentType: 'text/plain', filename: 'notes.txt' }
  ])
})

test('an attachment of another mailbox or on another message is not found', async () => {
  const { call, draft, json, writeDraft } = await setup()
  const upload = await call(chris, '/api/mailboxes/billing@acme.dev/attachments', {
    body: new Uint8Array([1, 2, 3]),
    method: 'POST'
  })
  const { id } = (await upload.json()) as { id: string }
  const message = 'One of the attachments could not be found. Upload it again.'

  expect(
    await json(
      chris,
      'POST',
      '/api/mailboxes/hello@acme.dev/drafts',
      draft({ attachmentIds: [id] })
    )
  ).toEqual({ body: { message }, status: 422 })

  await writeDraft(chris, 'billing@acme.dev', { attachmentIds: [id] })

  expect(
    await json(
      chris,
      'POST',
      '/api/mailboxes/billing@acme.dev/drafts',
      draft({ attachmentIds: [id] })
    )
  ).toEqual({ body: { message }, status: 422 })
})

test('an upload over 25 MiB is refused with its size as sent', async () => {
  const { call } = await setup()
  const size = 25 * 1024 * 1024 + 1
  const response = await call(chris, '/api/mailboxes/hello@acme.dev/attachments', {
    body: new Uint8Array(size),
    headers: { 'content-length': String(size) },
    method: 'POST'
  })

  expect(response.status).toEqual(413)
  expect(await response.json()).toEqual({
    message:
      'This message is 34 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'
  })
})

test('an upload counts at its encoded size: 18.75 MiB is the most one file can be', async () => {
  const { call } = await setup()
  const upload = (size: number) =>
    call(chris, '/api/mailboxes/hello@acme.dev/attachments', {
      body: new Uint8Array(size),
      method: 'POST'
    })
  const largest = await upload(19_660_800)
  const tooLarge = await upload(19_660_801)

  expect({
    largest: largest.status,
    tooLarge: { body: await tooLarge.json(), status: tooLarge.status }
  }).toEqual({
    largest: 200,
    tooLarge: {
      body: {
        message:
          'This message is 26 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'
      },
      status: 413
    }
  })
})

test('an upload has its filename cut and its content type reduced', async () => {
  const { call, run } = await setup()
  const name = 'a'.repeat(300)
  const upload = await call(
    chris,
    `/api/mailboxes/hello@acme.dev/attachments?filename=${name}`,
    {
      body: new Uint8Array([1]),
      headers: { 'content-type': 'Image/PNG; name="x"' },
      method: 'POST'
    }
  )
  const { id } = (await upload.json()) as { id: string }
  const row = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      return yield* sql<{ content_type: string; filename: string }>`
        SELECT filename, content_type FROM attachments WHERE id = ${id}
      `
    })
  )

  expect(row).toEqual([{ content_type: 'image/png', filename: 'a'.repeat(255) }])
})

test('an upload to a mailbox without access is a 403', async () => {
  const { call } = await setup()
  const response = await call(sam, '/api/mailboxes/billing@acme.dev/attachments', {
    body: new Uint8Array([1]),
    method: 'POST'
  })

  expect(response.status).toEqual(403)
})

const uncertainMessage =
  'We could not confirm that the message to sam@lee.co was sent. Check with the recipient before sending it again.'
const possibleDuplicate =
  'This message may already have been sent. Check with the recipient, then confirm to send it again.'

test('a send that ends without an answer is failed and uncertain, and retrying it asks first', async () => {
  const { columns, failWith, json, sent, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')

  await failWith('the mail service did not answer within 30 seconds', 'uncertain')

  const failed = await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect(failed.body).toEqual(
    expect.objectContaining({
      failureReason: 'the mail service did not answer within 30 seconds',
      isOutcomeUncertain: true,
      notice: uncertainMessage,
      state: 'failed'
    })
  )
  expect((await columns()).map((row) => row.outcome_uncertain)).toEqual([1])
  expect((await sent()).length).toEqual(1)

  for (const body of [undefined, {}, { confirmPossibleDuplicate: false }]) {
    expect(
      await json(chris, 'POST', `/api/messages/${written.id}/retry`, body)
    ).toEqual({ body: { message: possibleDuplicate }, status: 409 })
  }

  expect((await sent()).length).toEqual(1)

  await failWith(null)

  const retried = await json(chris, 'POST', `/api/messages/${written.id}/retry`, {
    confirmPossibleDuplicate: true
  })

  expect(retried.body).toEqual(
    expect.objectContaining({
      failureReason: null,
      isOutcomeUncertain: false,
      notice: null,
      state: 'sent'
    })
  )
  expect((await columns()).map((row) => row.outcome_uncertain)).toEqual([0])
  expect((await sent()).length).toEqual(2)
})

test('a definite refusal is not uncertain and retries without confirming', async () => {
  const { columns, failWith, json, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')

  await failWith('recipient rejected the message')

  const failed = await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect(failed.body.isOutcomeUncertain).toEqual(false)
  expect((await columns()).map((row) => row.outcome_uncertain)).toEqual([0])

  await failWith(null)

  const retried = await json(chris, 'POST', `/api/messages/${written.id}/retry`)

  expect(retried.body.state).toEqual('sent')
})

test('the rate limit is a definite failure with its own message', async () => {
  const { failWith, json, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')

  await failWith('sending rate limit reached')

  const result = await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect(result.body).toEqual(
    expect.objectContaining({
      isOutcomeUncertain: false,
      notice:
        'Cloudflare is limiting how fast this account can send. The message is saved under Failed. Wait a minute and retry.',
      state: 'failed'
    })
  )
})

test('the person who presses Send is the sender of a draft someone else wrote', async () => {
  const { columns, json, sent, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')
  const result = await json(sam, 'POST', `/api/drafts/${written.id}/send`)

  expect(result.body.from).toEqual({ address: 'hello@acme.dev', name: 'Sam' })
  expect((await sent()).map((mail) => mail.from.name)).toEqual(['Sam'])
  expect(await columns()).toEqual([
    {
      created_by: 'sam@example.com',
      from_name: 'Sam',
      outcome_uncertain: 0,
      subject: 'Hello there'
    }
  ])
})

test('control characters never reach the subject or the name of the outgoing mail', async () => {
  const { json, run, sent, writeDraft } = await setup()
  const raw = new TextEncoder().encode(
    [
      'From: Eve <eve@evil.example>',
      'To: hello@acme.dev',
      'Subject: =?utf-8?Q?Hi=0D=0ABcc:_evil@example.com?=',
      'Message-ID: <evil-1@evil.example>',
      'Date: Mon, 23 Nov 2026 11:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Hello.'
    ].join('\r\n')
  )
  const outcome = await run(
    receiveMail({
      raw,
      receivedAt: new Date('2026-11-23T11:00:00Z'),
      recipient: 'hello@acme.dev',
      sender: 'eve@evil.example',
      trustedAuthenticationHost: null
    })
  )

  if (outcome._tag !== 'Stored') {
    throw new Error('The test mail was not stored.')
  }

  await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* sql`UPDATE people SET name = ${'Sam\r\nBcc: x@y.co'} WHERE email = 'sam@example.com'`
    })
  )

  const reply = await writeDraft(sam, 'hello@acme.dev', {
    replyToMessageId: outcome.messageId,
    subject: '',
    to: []
  })
  const typed = await writeDraft(sam, 'hello@acme.dev', {
    subject: ' Hello\n\nBcc: x@y.co\t there '
  })

  await json(sam, 'POST', `/api/drafts/${reply.id}/send`)
  await json(sam, 'POST', `/api/drafts/${typed.id}/send`)

  expect(
    (await sent()).map((mail) => ({
      name: mail.from.name,
      subject: mail.subject
    }))
  ).toEqual([
    { name: 'Sam Bcc: x@y.co', subject: 'Re: Hi Bcc: evil@example.com' },
    { name: 'Sam Bcc: x@y.co', subject: 'Hello Bcc: x@y.co there' }
  ])
})

test('nothing is written from an archived mailbox', async () => {
  const { archive, failWith, json, call, writeDraft } = await setup()
  const draft = await writeDraft(chris, 'billing@acme.dev')
  const failed = await writeDraft(chris, 'billing@acme.dev')

  await failWith('mailbox full')
  await json(chris, 'POST', `/api/drafts/${failed.id}/send`)
  await failWith(null)
  await archive('billing@acme.dev')

  const refused = {
    body: {
      message:
        'billing@acme.dev is archived. Add it back to mail.config.ts and deploy before sending from it.'
    },
    status: 422
  }

  expect(
    await json(chris, 'POST', '/api/mailboxes/billing@acme.dev/drafts', {
      attachmentIds: [],
      cc: [],
      subject: 'Hi',
      text: 'Hi',
      to: ['x@y.co']
    })
  ).toEqual(refused)
  const upload = await call(chris, '/api/mailboxes/billing@acme.dev/attachments', {
    body: new Uint8Array([1]),
    method: 'POST'
  })

  expect({ body: await upload.json(), status: upload.status }).toEqual(refused)
  expect(
    await json(chris, 'PUT', `/api/drafts/${draft.id}`, {
      attachmentIds: [],
      cc: [],
      subject: 'Changed',
      text: 'Changed',
      to: ['x@y.co']
    })
  ).toEqual(refused)
  expect(await json(chris, 'POST', `/api/drafts/${draft.id}/send`)).toEqual(
    refused
  )
  expect(await json(chris, 'POST', `/api/messages/${failed.id}/retry`)).toEqual(
    refused
  )
})

test('a mailbox archived by deploy stays readable for its people and refuses every write', async () => {
  const { call, failWith, json, run, writeDraft } = await setup()
  const deployClient: Caller = { _tag: 'DeployClient' }
  const received = await run(seedMail('plain', 'hello@acme.dev'))

  if (received._tag !== 'Stored') {
    throw new Error('The test mail was not stored.')
  }

  const draft = await writeDraft(chris, 'hello@acme.dev')
  const failed = await writeDraft(chris, 'hello@acme.dev')

  await failWith('mailbox full')
  await json(chris, 'POST', `/api/drafts/${failed.id}/send`)
  await failWith(null)

  // What deploy posts when hello@acme.dev is removed from the config.
  const desired = desiredState(
    await Effect.runPromise(validateMailConfig(exampleConfig))
  )
  const current = await json(deployClient, 'GET', '/api/admin/state')
  const changes = planChanges(
    {
      ...desired,
      mailboxes: desired.mailboxes.filter(
        (mailbox) => mailbox.address !== 'hello@acme.dev'
      )
    },
    Schema.decodeUnknownSync(CurrentState)(current.body)
  )

  expect<unknown>(changes).toEqual([
    { _tag: 'ArchiveMailbox', address: 'hello@acme.dev' }
  ])
  expect(
    (await json(deployClient, 'POST', '/api/admin/changes', { changes })).status
  ).toEqual(204)

  // Chris still sees the mailbox, its threads and its messages.
  const me = await json(chris, 'GET', '/api/me')
  const list = await json(chris, 'GET', '/api/mailboxes/hello@acme.dev/threads')
  const threadIds = (list.body['threads'] as { id: string }[]).map(
    (thread) => thread.id
  )
  const thread = await json(chris, 'GET', `/api/threads/${received.threadId}`)

  expect({
    mailbox: (me.body['mailboxes'] as { address: string; state: string }[]).find(
      (mailbox) => mailbox.address === 'hello@acme.dev'
    )?.state,
    listed: threadIds.includes(received.threadId),
    status: [list.status, thread.status]
  }).toEqual({ listed: true, mailbox: 'archived', status: [200, 200] })

  const refused = {
    body: {
      message:
        'hello@acme.dev is archived. Add it back to mail.config.ts and deploy before sending from it.'
    },
    status: 422
  }
  const content = {
    attachmentIds: [],
    cc: [],
    subject: 'Hi',
    text: 'Hi',
    to: ['x@y.co']
  }
  const upload = await call(chris, '/api/mailboxes/hello@acme.dev/attachments', {
    body: new Uint8Array([1]),
    method: 'POST'
  })

  expect([
    await json(chris, 'POST', '/api/mailboxes/hello@acme.dev/drafts', content),
    { body: await upload.json(), status: upload.status },
    await json(chris, 'POST', `/api/drafts/${draft.id}/send`),
    await json(chris, 'POST', `/api/messages/${failed.id}/retry`),
    await json(chris, 'PUT', `/api/drafts/${draft.id}`, content)
  ]).toEqual([refused, refused, refused, refused, refused])
})

test('an update that lands after Send has claimed the draft changes nothing and is a 409', async () => {
  const { draft, duringSend, json, sent, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')
  let late: { body: Record<string, unknown>; status: number } | null = null

  await duringSend(
    Effect.promise(async () => {
      late = await json(
        chris,
        'PUT',
        `/api/drafts/${written.id}`,
        draft({ text: 'Changed too late' })
      )
    })
  )

  const result = await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect<unknown>(late).toEqual({
    body: {
      message: 'This message was already sent and can no longer be edited.'
    },
    status: 409
  })
  expect(result.body.text).toEqual('Hi Sam')
  expect((await sent()).map((mail) => mail.text)).toEqual(['Hi Sam'])
})

test('a retry of something that is not failed says why', async () => {
  const { duringSend, json, run, writeDraft } = await setup()
  const received = await run(seedMail('plain', 'hello@acme.dev'))

  if (received._tag !== 'Stored') {
    throw new Error('The test mail was not stored.')
  }

  const written = await writeDraft(chris, 'hello@acme.dev')
  const retry = (id: string) => json(chris, 'POST', `/api/messages/${id}/retry`)
  let whileSending: { body: Record<string, unknown>; status: number } | null =
    null

  expect(await retry(written.id)).toEqual({
    body: { message: 'This message has not been sent yet. Use Send.' },
    status: 409
  })
  expect(await retry(received.messageId)).toEqual({
    body: { message: 'Only messages you sent can be retried.' },
    status: 409
  })

  await duringSend(
    Effect.promise(async () => {
      whileSending = await retry(written.id)
    })
  )
  await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect<unknown>(whileSending).toEqual({
    body: { message: 'This message is being sent. Refresh in a moment.' },
    status: 409
  })
  expect(await retry(written.id)).toEqual({
    body: { message: 'This message was already sent.' },
    status: 409
  })
})

test('a retry that works marks the thread read again', async () => {
  const { failWith, json, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')
  const isRead = async () => {
    const listed = await json(chris, 'GET', '/api/mailboxes/hello@acme.dev/threads')
    const threads = listed.body.threads as { isRead: boolean }[]

    return threads.map((thread) => thread.isRead)
  }

  await failWith('mailbox full')
  await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect(await isRead()).toEqual([false])

  await failWith(null)
  await json(chris, 'POST', `/api/messages/${written.id}/retry`)

  expect(await isRead()).toEqual([true])
})

test('a draft with too many attachments, or a subject that is too long, is a 422', async () => {
  const { draft, json } = await setup()
  const ids = Array.from({ length: 33 }, (unused, index) => `file-${index}`)

  expect(
    await json(
      chris,
      'POST',
      '/api/mailboxes/hello@acme.dev/drafts',
      draft({ attachmentIds: ids })
    )
  ).toEqual({
    body: {
      message:
        'This message has 33 attachments. The limit is 32. Remove some attachments or send it in two parts.'
    },
    status: 422
  })
  expect(
    await json(
      chris,
      'POST',
      '/api/mailboxes/hello@acme.dev/drafts',
      draft({ subject: 'a'.repeat(1001) })
    )
  ).toEqual({
    body: {
      message: 'The subject is too long. Keep it to 1000 characters or fewer.'
    },
    status: 422
  })
})

test('an upload stops reading the body once it is past the limit', async () => {
  const { call } = await setup()
  const chunk = new Uint8Array(1024 * 1024)
  let pulled = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1

      if (pulled > 100) {
        controller.close()

        return
      }

      controller.enqueue(chunk)
    }
  })
  const response = await call(chris, '/api/mailboxes/hello@acme.dev/attachments', {
    body,
    duplex: 'half',
    method: 'POST'
  } as RequestInit)

  expect(response.status).toEqual(413)
  expect(pulled < 40).toEqual(true)
})

test('a send whose provider id is already stored is answered as sent', async () => {
  const { json, run, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')
  const raw = new TextEncoder().encode(
    [
      'From: Chris <hello@acme.dev>',
      'To: hello@acme.dev',
      'Subject: Hello there',
      'Message-ID: <recorded-1@recording.test>',
      'Date: Mon, 23 Nov 2026 11:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Hi'
    ].join('\r\n')
  )

  await run(
    receiveMail({
      raw,
      receivedAt: new Date('2026-11-23T11:00:00Z'),
      recipient: 'hello@acme.dev',
      sender: 'hello@acme.dev',
      trustedAuthenticationHost: null
    })
  )

  const result = await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect(result.body).toEqual(
    expect.objectContaining({ rfcMessageId: null, state: 'sent' })
  )

  const stored = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      return yield* sql<{
        provider_message_id: string | null
        rfc_message_id: string | null
        state: string
      }>`
        SELECT state, rfc_message_id, provider_message_id FROM messages
        WHERE id = ${written.id}
      `
    })
  )

  expect(stored).toEqual([
    {
      provider_message_id: '<recorded-1@recording.test>',
      rfc_message_id: null,
      state: 'sent'
    }
  ])
})

test('an upload is stamped with the time it came in, so the daily sweep can find it', async () => {
  const { call, run } = await setup()
  const before = new Date().toISOString()
  const upload = await call(chris, '/api/mailboxes/hello@acme.dev/attachments', {
    body: new Uint8Array([1, 2, 3]),
    method: 'POST'
  })
  const { id } = (await upload.json()) as { id: string }
  const rows = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      return yield* sql<{ message_id: string; uploaded_at: string }>`
        SELECT message_id, uploaded_at FROM attachments WHERE id = ${id}
      `
    })
  )

  expect(rows.map((row) => row.message_id)).toEqual([''])
  expect((rows[0]?.uploaded_at ?? '') >= before).toEqual(true)
})

test('an upload that a draft drops is deleted from the object store', async () => {
  const { call, draft, json, run, writeDraft } = await setup()
  const upload = await call(chris, '/api/mailboxes/hello@acme.dev/attachments', {
    body: new Uint8Array([1, 2, 3]),
    method: 'POST'
  })
  const { id } = (await upload.json()) as { id: string }
  const key = `attachments/hello@acme.dev/uploads/${id}`
  const stored = () =>
    run(
      Effect.gen(function* () {
        return (yield* (yield* RawMailStore).get(key))._tag
      })
    )
  const written = await writeDraft(chris, 'hello@acme.dev', {
    attachmentIds: [id]
  })

  expect(await stored()).toEqual('Some')

  await json(chris, 'PUT', `/api/drafts/${written.id}`, draft())

  expect(await stored()).toEqual('None')
})

test('attachments count at their encoded size when the message is sent', async () => {
  const { call, json, sent, writeDraft } = await setup()
  // Two files of 10 MiB are sent as about 26.7 MiB.
  const upload = async () => {
    const response = await call(
      chris,
      '/api/mailboxes/hello@acme.dev/attachments',
      { body: new Uint8Array(10 * 1024 * 1024), method: 'POST' }
    )

    return ((await response.json()) as { id: string }).id
  }
  const written = await writeDraft(chris, 'hello@acme.dev', {
    attachmentIds: [await upload(), await upload()]
  })

  expect(await json(chris, 'POST', `/api/drafts/${written.id}/send`)).toEqual({
    body: {
      message:
        'This message is 27 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'
    },
    status: 422
  })
  expect(await sent()).toEqual([])
})

// --- discarding a draft ------------------------------------------------------

async function listedThreadIds(
  json: Awaited<ReturnType<typeof setup>>['json'],
  mailbox: string
) {
  const list = await json(chris, 'GET', `/api/mailboxes/${mailbox}/threads`)

  return (list.body['threads'] as { id: string }[]).map((thread) => thread.id)
}

test('discarding a new message removes the draft, its attachments and its thread', async () => {
  const { call, json, run, writeDraft } = await setup()
  const upload = await call(chris, '/api/mailboxes/hello@acme.dev/attachments', {
    body: new Uint8Array([1, 2, 3]),
    method: 'POST'
  })
  const { id } = (await upload.json()) as { id: string }
  const key = `attachments/hello@acme.dev/uploads/${id}`
  const written = await writeDraft(chris, 'hello@acme.dev', {
    attachmentIds: [id]
  })
  const before = await listedThreadIds(json, 'hello@acme.dev')
  const discarded = await call(chris, `/api/drafts/${written.id}`, {
    method: 'DELETE'
  })
  const counts = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const stored = yield* (yield* RawMailStore).get(key)
      const rows = yield* sql<{ total: number }>`
        SELECT
          (SELECT count(*) FROM messages WHERE id = ${written.id}) +
          (SELECT count(*) FROM attachments WHERE id = ${id}) +
          (SELECT count(*) FROM threads WHERE id = ${written.threadId}) AS total
      `
      const parties = yield* sql<{ count: number }>`
        SELECT count(*) AS count FROM message_parties WHERE message_id = ${written.id}
      `

      return {
        object: stored._tag,
        parties: parties[0]?.count,
        rows: rows[0]?.total
      }
    })
  )

  expect({
    after: await listedThreadIds(json, 'hello@acme.dev'),
    before,
    body: await discarded.text(),
    counts,
    status: discarded.status
  }).toEqual({
    after: [],
    before: [written.threadId],
    body: '',
    counts: { object: 'None', parties: 0, rows: 0 },
    status: 204
  })
  expect(await json(chris, 'GET', `/api/threads/${written.threadId}`)).toEqual({
    body: {
      message: 'This thread no longer exists. Go back to the mailbox and refresh.'
    },
    status: 404
  })
})

test('discarding a reply keeps the thread and its other messages', async () => {
  const { call, json, run } = await setup()
  const received = await run(seedMail('plain', 'hello@acme.dev'))

  if (received._tag !== 'Stored') {
    throw new Error('The test mail was not stored.')
  }

  const reply = await json(chris, 'POST', '/api/mailboxes/hello@acme.dev/drafts', {
    attachmentIds: [],
    cc: [],
    replyToMessageId: received.messageId,
    subject: '',
    text: 'Thanks',
    to: []
  })
  const replyId = (reply.body as { id: string }).id
  const discarded = await call(chris, `/api/drafts/${replyId}`, {
    method: 'DELETE'
  })
  const thread = await json(chris, 'GET', `/api/threads/${received.threadId}`)

  expect({
    listed: await listedThreadIds(json, 'hello@acme.dev'),
    messages: (thread.body['messages'] as { id: string }[]).map(
      (message) => message.id
    ),
    status: discarded.status
  }).toEqual({
    listed: [received.threadId],
    messages: [received.messageId],
    status: 204
  })
})

test('a draft that was sent cannot be discarded, and nothing is deleted', async () => {
  const { call, json, rows, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')

  await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  const discarded = await call(chris, `/api/drafts/${written.id}`, {
    method: 'DELETE'
  })

  expect({
    body: await discarded.json(),
    rows: (await rows()).map((row) => row.state),
    status: discarded.status
  }).toEqual({
    body: {
      message: 'This message was already sent and can no longer be discarded.'
    },
    rows: ['sent'],
    status: 409
  })
})

test('a draft cannot be discarded without access or in an archived mailbox', async () => {
  const { archive, call, rows, writeDraft } = await setup()
  const billing = await writeDraft(chris, 'billing@acme.dev')
  const answer = async (caller: Caller, id: string) => {
    const response = await call(caller, `/api/drafts/${id}`, {
      method: 'DELETE'
    })

    return { body: await response.json(), status: response.status }
  }

  expect(await answer(sam, billing.id)).toEqual({
    body: { message: noAccessToBilling },
    status: 403
  })

  await archive('billing@acme.dev')

  expect(await answer(chris, billing.id)).toEqual({
    body: {
      message:
        'billing@acme.dev is archived. Add it back to mail.config.ts and deploy before sending from it.'
    },
    status: 422
  })
  expect(await answer(chris, 'nothing')).toEqual({
    body: { message: 'This draft no longer exists.' },
    status: 404
  })
  expect((await rows()).map((row) => row.state)).toEqual(['draft'])
})

// --- giving up on a send that never finished -----------------------------------

// A draft that a send claimed this many minutes ago and never finished.
async function stuckFor(
  context: Awaited<ReturnType<typeof setup>>,
  minutes: number
) {
  const written = await context.writeDraft(chris, 'hello@acme.dev')
  const queuedAt = new Date(Date.now() - minutes * 60_000).toISOString()

  await context.run(
    Effect.gen(function* () {
      yield* (yield* SendingQueries).moveToQueued(
        written.id,
        'draft',
        true,
        queuedAt
      )
    })
  )

  return { queuedAt, written }
}

test('a send claims the draft with the time it started', async () => {
  const { duringSend, json, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')
  let whileSending: unknown = null

  await duringSend(
    Effect.promise(async () => {
      const thread = await json(chris, 'GET', `/api/threads/${written.threadId}`)

      whileSending = (
        thread.body['messages'] as { queuedAt: unknown; state: string }[]
      ).map((message) => ({ queuedAt: message.queuedAt, state: message.state }))
    })
  )

  const result = await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect<unknown>({ result: result.body.queuedAt, whileSending }).toEqual({
    result: expect.any(String),
    whileSending: [{ queuedAt: expect.any(String), state: 'queued' }]
  })
})

test('a message queued for more than 5 minutes can be given up, and then asks before it is sent again', async () => {
  const context = await setup()
  const { queuedAt, written } = await stuckFor(context, 6)
  const givenUp = await context.json(
    chris,
    'POST',
    `/api/messages/${written.id}/give-up`
  )

  expect(givenUp).toEqual({
    body: expect.objectContaining({
      failureReason: 'the send did not finish',
      isOutcomeUncertain: true,
      notice:
        'We could not confirm that the message to sam@lee.co was sent. Check with the recipient before sending it again.',
      queuedAt,
      state: 'failed'
    }),
    status: 200
  })
  expect(
    await context.json(chris, 'POST', `/api/messages/${written.id}/retry`)
  ).toEqual({ body: { message: possibleDuplicate }, status: 409 })
  expect(await context.sent()).toEqual([])
})

test('a stalled send that finishes after a give-up and a confirmed retry does not overwrite the retry', async () => {
  const context = await setup()
  const written = await context.writeDraft(chris, 'hello@acme.dev')
  let isFirst = true
  let retried: { body: Record<string, unknown>; status: number } | null = null

  // While the first send waits for the provider, five minutes pass: the
  // person gives up, retries and confirms, and the retry is sent. Then the
  // first send's provider refuses.
  await context.duringSend(
    Effect.suspend(() => {
      if (!isFirst) {
        return Effect.void
      }

      isFirst = false

      return Effect.promise(async () => {
        await context.run(
          Effect.gen(function* () {
            const sql = yield* SqlClient

            yield* sql`
              UPDATE messages SET queued_at = ${new Date(Date.now() - 6 * 60_000).toISOString()}
              WHERE id = ${written.id}
            `
          })
        )
        await context.json(chris, 'POST', `/api/messages/${written.id}/give-up`)
        retried = await context.json(chris, 'POST', `/api/messages/${written.id}/retry`, {
          confirmPossibleDuplicate: true
        })
        await context.failWith('the first attempt was refused')
      })
    })
  )

  const first = await context.json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect<unknown>(retried).toEqual({
    body: expect.objectContaining({ isOutcomeUncertain: false, state: 'sent' }),
    status: 200
  })
  // The first attempt gets the message as it is: sent by the retry.
  expect(first.body).toEqual(expect.objectContaining({ state: 'sent' }))
  expect(await context.rows()).toEqual([
    expect.objectContaining({ failure_reason: null, state: 'sent' })
  ])
})

test('a message queued for less than 5 minutes cannot be given up', async () => {
  const context = await setup()
  const { written } = await stuckFor(context, 4)

  expect(
    await context.json(chris, 'POST', `/api/messages/${written.id}/give-up`)
  ).toEqual({
    body: {
      message:
        'This message started sending less than 5 minutes ago. Wait a little, then refresh.'
    },
    status: 409
  })
  expect((await context.rows()).map((row) => row.state)).toEqual(['queued'])
})

test('only a queued message can be given up', async () => {
  const { json, rows, writeDraft } = await setup()
  const draft = await writeDraft(chris, 'hello@acme.dev')
  const sent = await writeDraft(chris, 'hello@acme.dev')

  await json(chris, 'POST', `/api/drafts/${sent.id}/send`)

  const notSending = {
    body: {
      message: 'This message is not being sent. Refresh to see where it is.'
    },
    status: 409
  }

  expect(await json(chris, 'POST', `/api/messages/${draft.id}/give-up`)).toEqual(
    notSending
  )
  expect(await json(chris, 'POST', `/api/messages/${sent.id}/give-up`)).toEqual(
    notSending
  )
  expect(await json(sam, 'POST', `/api/messages/nothing/give-up`)).toEqual({
    body: {
      message: 'This message no longer exists. Go back to the mailbox and refresh.'
    },
    status: 404
  })
  expect((await rows()).map((row) => row.state)).toEqual(['draft', 'sent'])
})

// A draft with one uploaded attachment, and a way to count what is left of it.
async function draftWithAttachment(context: Awaited<ReturnType<typeof setup>>) {
  const upload = await context.call(
    chris,
    '/api/mailboxes/hello@acme.dev/attachments',
    { body: new Uint8Array([1, 2, 3]), method: 'POST' }
  )
  const { id } = (await upload.json()) as { id: string }
  const key = `attachments/hello@acme.dev/uploads/${id}`
  const written = await context.writeDraft(chris, 'hello@acme.dev', {
    attachmentIds: [id]
  })
  const remains = () =>
    context.run(
      Effect.gen(function* () {
        const sql = yield* SqlClient
        const stored = yield* (yield* RawMailStore).get(key)
        const counts = yield* sql<{
          attachments: number
          messages: number
          threads: number
        }>`
          SELECT
            (SELECT count(*) FROM attachments WHERE id = ${id}) AS attachments,
            (SELECT count(*) FROM messages WHERE id = ${written.id}) AS messages,
            (SELECT count(*) FROM threads WHERE id = ${written.threadId}) AS threads
        `

        return { ...counts[0], object: stored._tag }
      })
    )

  return { remains, written }
}

test('a send that comes after the first step of a discard finds no draft and sends nothing', async () => {
  const context = await setup()
  const { remains, written } = await draftWithAttachment(context)
  let send: { body: Record<string, unknown>; status: number } | null = null

  context.useQueries((real) => ({
    ...real,
    deleteDraft: (id) =>
      real.deleteDraft(id).pipe(
        Effect.tap(() =>
          Effect.promise(async () => {
            send = await context.json(
              chris,
              'POST',
              `/api/drafts/${written.id}/send`
            )
          })
        )
      )
  }))

  const discarded = await context.call(chris, `/api/drafts/${written.id}`, {
    method: 'DELETE'
  })

  expect<unknown>({
    remains: await remains(),
    send,
    sent: await context.sent(),
    status: discarded.status
  }).toEqual({
    remains: { attachments: 0, messages: 0, object: 'None', threads: 0 },
    send: { body: { message: 'This draft no longer exists.' }, status: 404 },
    sent: [],
    status: 204
  })
})

test('a send that read the draft before a discard deleted it is not sent', async () => {
  const context = await setup()
  const { remains, written } = await draftWithAttachment(context)

  context.useQueries((real) => ({
    ...real,
    moveToQueued: (id, from, isConfirmed, queuedAt) =>
      Effect.promise(() =>
        context.call(chris, `/api/drafts/${written.id}`, { method: 'DELETE' })
      ).pipe(Effect.andThen(real.moveToQueued(id, from, isConfirmed, queuedAt)))
  }))

  const send = await context.json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect<unknown>({
    remains: await remains(),
    send,
    sent: await context.sent()
  }).toEqual({
    remains: { attachments: 0, messages: 0, object: 'None', threads: 0 },
    send: {
      body: {
        message: 'This message no longer exists. Go back to the mailbox and refresh.'
      },
      status: 404
    },
    sent: []
  })
})

test('a discard that comes after the claim of a send is a 409 and deletes nothing', async () => {
  const context = await setup()
  const { remains, written } = await draftWithAttachment(context)

  context.useQueries((real) => ({
    ...real,
    deleteDraft: (id) =>
      real
        .moveToQueued(id, 'draft', true, new Date().toISOString())
        .pipe(Effect.andThen(real.deleteDraft(id)))
  }))

  const discarded = await context.json(chris, 'DELETE', `/api/drafts/${written.id}`)

  expect<unknown>({
    discarded,
    remains: await remains(),
    rows: (await context.rows()).map((row) => row.state)
  }).toEqual({
    discarded: {
      body: {
        message: 'This message was already sent and can no longer be discarded.'
      },
      status: 409
    },
    remains: { attachments: 1, messages: 1, object: 'Some', threads: 1 },
    rows: ['queued']
  })
})

test('an update that a discard overtakes is a 404, before or after its text was written', async () => {
  for (const step of ['updateDraft', 'replaceDraftAttachments'] as const) {
    const context = await setup()
    const written = await context.writeDraft(chris, 'hello@acme.dev')
    let isFirstCall = true

    context.useQueries((real) => ({
      ...real,
      [step]: (...args: never[]) => {
        const run = (real[step] as (...args: never[]) => Effect.Effect<unknown, unknown>)(
          ...args
        )

        if (!isFirstCall) {
          return run
        }

        isFirstCall = false

        return Effect.promise(() =>
          context.json(chris, 'DELETE', `/api/drafts/${written.id}`)
        ).pipe(Effect.andThen(run))
      }
    }))

    expect({
      answer: await context.json(
        chris,
        'PUT',
        `/api/drafts/${written.id}`,
        context.draft({ text: 'Too late' })
      ),
      step
    }).toEqual({
      answer: { body: { message: 'This draft no longer exists.' }, status: 404 },
      step
    })
  }
})

test('a second discard of the same draft is a 404', async () => {
  const context = await setup()
  const { remains, written } = await draftWithAttachment(context)
  let first: { body: Record<string, unknown>; status: number } | null = null

  let isFirstCall = true

  // The first discard is overtaken by another one between its read of the
  // draft and its delete.
  context.useQueries((real) => ({
    ...real,
    deleteDraft: (id) => {
      if (!isFirstCall) {
        return real.deleteDraft(id)
      }

      isFirstCall = false

      return Effect.promise(async () => {
        first = await context.json(chris, 'DELETE', `/api/drafts/${id}`)
      }).pipe(Effect.andThen(real.deleteDraft(id)))
    }
  }))

  const second = await context.json(chris, 'DELETE', `/api/drafts/${written.id}`)
  const third = await context.json(chris, 'DELETE', `/api/drafts/${written.id}`)

  expect<unknown>({
    first,
    remains: await remains(),
    second,
    third
  }).toEqual({
    first: { body: null, status: 204 },
    remains: { attachments: 0, messages: 0, object: 'None', threads: 0 },
    second: { body: { message: 'This draft no longer exists.' }, status: 404 },
    third: { body: { message: 'This draft no longer exists.' }, status: 404 }
  })
})

test('attachments that are not all read within 60 seconds fail the send for sure', async () => {
  const { call, run, writeDraft } = await setup()
  const ids: string[] = []

  for (let number = 0; number < 3; number += 1) {
    const upload = await call(chris, '/api/mailboxes/hello@acme.dev/attachments', {
      body: new Uint8Array([1, 2, 3]),
      method: 'POST'
    })

    ids.push(((await upload.json()) as { id: string }).id)
  }

  const written = await writeDraft(chris, 'hello@acme.dev', {
    attachmentIds: ids
  })

  const result = await run(
    Effect.gen(function* () {
      const store = yield* RawMailStore
      const fiber = yield* Effect.forkChild(
        claimAndDeliver({
          from: 'draft',
          id: written.id,
          isConfirmed: true,
          person: { email: decodeEmail('chris@example.com'), name: 'Chris' },
          prepare: (row) =>
            queueDraft(
              { ...contentOf(row), state: 'draft' },
              { attachmentCount: 3, sizeInBytes: 10 }
            )
        }).pipe(
          // Each file takes 25 seconds: every one is quick enough on its
          // own, all three together are not.
          Effect.provideService(RawMailStore, {
            ...store,
            get: (key) => Effect.sleep('25 seconds').pipe(Effect.andThen(store.get(key)))
          })
        )
      )

      yield* TestClock.adjust('59 seconds')

      const early = fiber.pollUnsafe()

      yield* TestClock.adjust('2 seconds')

      return { early, response: yield* Fiber.join(fiber) }
    }).pipe(Effect.provide(TestClock.layer()))
  )

  expect<unknown>(result.early).toEqual(undefined)
  expect(result.response).toEqual(
    expect.objectContaining({
      failureReason: 'an attachment file could not be read',
      isOutcomeUncertain: false,
      state: 'failed'
    })
  )
})

test('a confirmed retry that is refused leaves the message uncertain, and only a send that works clears it', async () => {
  const { columns, failWith, json, sent, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')
  const retry = (body?: unknown) =>
    json(chris, 'POST', `/api/messages/${written.id}/retry`, body)

  await failWith('no answer', 'uncertain')
  await json(chris, 'POST', `/api/drafts/${written.id}/send`)
  await failWith('recipient not allowed', 'refused')

  const refused = await retry({ confirmPossibleDuplicate: true })

  expect(refused.body).toEqual(
    expect.objectContaining({
      failureReason: 'recipient not allowed',
      isOutcomeUncertain: true,
      notice: uncertainMessage,
      state: 'failed'
    })
  )
  expect((await columns()).map((row) => row.outcome_uncertain)).toEqual([1])
  expect(await retry()).toEqual({
    body: { message: possibleDuplicate },
    status: 409
  })
  expect((await sent()).length).toEqual(1)

  await failWith(null)

  const worked = await retry({ confirmPossibleDuplicate: true })

  expect(worked.body.state).toEqual('sent')
  expect((await columns()).map((row) => row.outcome_uncertain)).toEqual([0])
})

test('a retry that works leaves the thread unread when mail arrived after the failure', async () => {
  const { failWith, json, run, writeDraft } = await setup()
  const first = await run(seedMail('plain', 'hello@acme.dev'))

  if (first._tag !== 'Stored') {
    throw new Error('The test mail was not stored.')
  }

  const written = await writeDraft(sam, 'hello@acme.dev', {
    replyToMessageId: first.messageId,
    subject: '',
    to: []
  })
  const isRead = async () => {
    const listed = await json(sam, 'GET', '/api/mailboxes/hello@acme.dev/threads')
    const threads = listed.body.threads as { isRead: boolean }[]

    return threads.map((thread) => thread.isRead)
  }

  await failWith('mailbox full')
  await json(sam, 'POST', `/api/drafts/${written.id}/send`)
  await run(seedMail('reply', 'hello@acme.dev'))
  await failWith(null)

  const retried = await json(sam, 'POST', `/api/messages/${written.id}/retry`)

  expect(retried.body.state).toEqual('sent')
  expect(await isRead()).toEqual([false])
})

test('a draft saved when the claim lands between its text and its attachments is answered honestly', async () => {
  const { draft, json, rows, useQueries, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')

  useQueries((real) => ({
    ...real,
    updateDraft: (id, content) =>
      real
        .updateDraft(id, content)
        .pipe(
          Effect.tap(() =>
            real.moveToQueued(id, 'draft', true, new Date().toISOString())
          )
        )
  }))

  expect(
    await json(chris, 'PUT', `/api/drafts/${written.id}`, draft())
  ).toEqual({
    body: {
      message:
        'A send started while you were editing. The text you saved is part of it, but your attachment changes may not be.'
    },
    status: 409
  })
  expect((await rows()).map((row) => row.state)).toEqual(['queued'])
})

test('a subject of exactly 1000 characters is accepted', async () => {
  const { writeDraft } = await setup()

  await writeDraft(chris, 'hello@acme.dev', { subject: 'a'.repeat(1000) })
})

// A copy of the sent mail that is already stored, with the id the recording
// sender will give.
function copyWithProviderId(references: string) {
  return new TextEncoder().encode(
    [
      'From: Chris <hello@acme.dev>',
      'To: hello@acme.dev',
      'Subject: Re: Your receipt',
      'Message-ID: <recorded-1@recording.test>',
      `In-Reply-To: ${references}`,
      `References: ${references}`,
      'Date: Mon, 23 Nov 2026 11:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Hi'
    ].join('\r\n')
  )
}

const storedState = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient

    return yield* sql<{
      provider_message_id: string | null
      rfc_message_id: string | null
      state: string
    }>`
      SELECT state, rfc_message_id, provider_message_id FROM messages
      WHERE id = ${id}
    `
  })

async function duplicateRetry(isCopyNewer: boolean) {
  const { failWith, json, run, writeDraft } = await setup()
  const first = await run(seedMail('plain', 'hello@acme.dev'))

  if (first._tag !== 'Stored') {
    throw new Error('The test mail was not stored.')
  }

  const receiveCopy = () =>
    run(
      receiveMail({
        raw: copyWithProviderId('<receipt-1@stripe.com>'),
        receivedAt: new Date('2026-11-23T11:00:00Z'),
        recipient: 'hello@acme.dev',
        sender: 'hello@acme.dev',
        trustedAuthenticationHost: null
      })
    )

  if (!isCopyNewer) {
    await receiveCopy()
  }

  const written = await writeDraft(chris, 'hello@acme.dev', {
    replyToMessageId: first.messageId,
    subject: '',
    to: []
  })

  await failWith('mailbox full')
  await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  if (isCopyNewer) {
    await receiveCopy()
  }

  await failWith(null)

  const retried = await json(chris, 'POST', `/api/messages/${written.id}/retry`)
  const listed = await json(chris, 'GET', '/api/mailboxes/hello@acme.dev/threads')

  return {
    isRead: (listed.body.threads as { isRead: boolean }[]).map(
      (thread) => thread.isRead
    ),
    retried,
    stored: await run(storedState(written.id))
  }
}

test('a retry whose provider id is already stored is saved as sent, and marks the thread read when nothing newer arrived', async () => {
  const result = await duplicateRetry(false)

  expect(result.retried.body.state).toEqual('sent')
  expect(result.stored).toEqual([
    {
      provider_message_id: '<recorded-1@recording.test>',
      rfc_message_id: null,
      state: 'sent'
    }
  ])
  expect(result.isRead).toEqual([true])
})

test('a retry whose provider id is already stored leaves the thread unread when mail arrived after the failure', async () => {
  const result = await duplicateRetry(true)

  expect(result.retried.body.state).toEqual('sent')
  expect(result.stored.map((row) => row.state)).toEqual(['sent'])
  expect(result.isRead).toEqual([false])
})

test('when the second save of a colliding send fails, the answer is the stored state', async () => {
  const { json, run, useThreads, writeDraft } = await setup()
  const written = await writeDraft(chris, 'hello@acme.dev')

  await run(
    receiveMail({
      raw: copyWithProviderId('<receipt-0@stripe.com>'),
      receivedAt: new Date('2026-11-23T11:00:00Z'),
      recipient: 'hello@acme.dev',
      sender: 'hello@acme.dev',
      trustedAuthenticationHost: null
    })
  )

  let saves = 0

  useThreads((real) => ({
    ...real,
    saveMessage: (message, details) => {
      saves += 1

      return saves === 2
        ? Effect.fail(new DatabaseTimeout({ operation: 'saveMessage' }))
        : real.saveMessage(message, details)
    }
  }))

  const result = await json(chris, 'POST', `/api/drafts/${written.id}/send`)

  expect(result.status).toEqual(200)
  expect(result.body.state).toEqual('queued')
  expect((await run(storedState(written.id))).map((row) => row.state)).toEqual([
    'queued'
  ])
})
