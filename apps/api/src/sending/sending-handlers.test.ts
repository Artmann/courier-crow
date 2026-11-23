import { expect, test } from 'bun:test'
import { EmailAddress } from '@mailbox/core'
import { Context, Effect, Layer, Schema, Scope } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'

import { DirectoryRepository } from '../database/directory-repository'
import { ReadingQueries } from '../database/reading-queries'
import { SendingQueries } from '../database/sending-queries'
import { seedExampleDirectory, TestDatabase } from '../database/test-database'
import { ThreadRepository } from '../database/thread-repository'
import { receiveMail } from '../receiving/receive-mail'
import { RawMailStore, RawMailStoreMemory } from '../storage/raw-mail-store'
import { IdentityFixed } from '../testing/identity-fixed'
import { seedMail } from '../testing/seed-mail'
import { makeWebHandler } from '../web-handler'
import type { ApiServices } from '../web-handler'
import type { Caller } from '../identity/identity'
import { MailSenderRecording, SentMailLog } from './mail-sender'

const decodeEmail = Schema.decodeUnknownSync(EmailAddress)

const chris: Caller = { _tag: 'Person', email: decodeEmail('chris@example.com') }
const sam: Caller = { _tag: 'Person', email: decodeEmail('sam@example.com') }

const baseLayer = Layer.mergeAll(
  DirectoryRepository.layer,
  MailSenderRecording,
  RawMailStoreMemory,
  ReadingQueries.layer,
  SendingQueries.layer,
  ThreadRepository.layer
).pipe(Layer.provideMerge(TestDatabase))

type Base = Layer.Success<typeof baseLayer>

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

  function call(caller: Caller, path: string, init?: RequestInit) {
    const services = Layer.merge(
      Layer.succeedContext(context as Context.Context<Base>),
      IdentityFixed(caller)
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

  const failWith = (reason: string | null) =>
    run(
      Effect.gen(function* () {
        yield* (yield* SentMailLog).failWith(reason)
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

  return { call, draft, failWith, json, rows, run, sent, writeDraft }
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
    message: null,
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
        id: written.threadId,
        isRead: true,
        lastMessageAt: expect.any(String),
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
      message:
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
      message: null,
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

  expect(failed.body.message).toEqual(
    'The message to sam@lee.co and 2 more was not sent: mailbox full. It is saved under Failed. Open it and choose Retry.'
  )
})

test('62 recipients are refused and the sender is not called', async () => {
  const { json, sent, writeDraft } = await setup()
  const recipients = Array.from({ length: 62 }, (unused, index) => `p${index}@lee.co`)
  const written = await writeDraft(chris, 'hello@acme.dev', { to: recipients })

  expect(
    await json(chris, 'POST', `/api/drafts/${written.id}/send`)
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
      message:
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

test('an upload over 25 MiB is refused with its size', async () => {
  const { call } = await setup()
  const response = await call(chris, '/api/mailboxes/hello@acme.dev/attachments', {
    body: new Uint8Array(25 * 1024 * 1024 + 1),
    method: 'POST'
  })

  expect(response.status).toEqual(413)
  expect(await response.json()).toEqual({
    message:
      'This message is 26 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'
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
