import { expect, test } from 'bun:test'
import type { SendEmail } from '@cloudflare/workers-types'
import { EmailAddress } from '@couriercrow/core'
import { Effect, Exit, Fiber, Layer, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import {
  MailSender,
  MailSenderCloudflare,
  MailSenderRecording,
  SendFailed,
  SendUncertain,
  SentMailLog
} from './mail-sender'
import type { OutgoingMail } from './mail-sender'

const decodeEmail = Schema.decodeUnknownSync(EmailAddress)

const mail: OutgoingMail = {
  attachments: [
    {
      content: new Uint8Array([1, 2, 3]),
      contentType: 'application/pdf',
      filename: 'a.pdf'
    }
  ],
  cc: [decodeEmail('ann@lee.co')],
  from: { address: decodeEmail('hello@acme.dev'), name: 'Chris' },
  inReplyTo: '<b@x>',
  references: ['<a@x>', '<b@x>'],
  subject: 'Hello',
  text: 'Hi',
  to: [decodeEmail('sam@lee.co')]
}

// A hand-written object with the shape of the send_email binding. It is not
// the real service: only what the docs and the types say is checked.
function fakeBinding(
  send: (message: unknown) => Promise<{ messageId: string }>
): SendEmail {
  return { send } as unknown as SendEmail
}

function sendWith(binding: SendEmail, program = mail) {
  return Effect.gen(function* () {
    return yield* (yield* MailSender).send(program)
  }).pipe(
    Effect.provide(MailSenderCloudflare(binding)),
    Effect.result,
    Effect.runPromise
  )
}

function failing(code: string | null, message: string): SendEmail {
  return fakeBinding(() =>
    Promise.reject(
      Object.assign(new Error(message), code === null ? {} : { code })
    )
  )
}

test('the binding gets the message as the builder describes it', async () => {
  const received: unknown[] = []
  const result = await sendWith(
    fakeBinding((message) => {
      received.push(message)

      return Promise.resolve({ messageId: 'abc@acme.dev' })
    })
  )

  expect<unknown>(result).toEqual({
    success: { providerMessageId: 'abc@acme.dev' }
  })
  expect(received).toEqual([
    {
      attachments: [
        {
          content: new Uint8Array([1, 2, 3]),
          disposition: 'attachment',
          filename: 'a.pdf',
          type: 'application/pdf'
        }
      ],
      cc: ['ann@lee.co'],
      from: { email: 'hello@acme.dev', name: 'Chris' },
      headers: { 'In-Reply-To': '<b@x>', References: '<a@x> <b@x>' },
      subject: 'Hello',
      text: 'Hi',
      to: ['sam@lee.co']
    }
  ])
})

test('an app message goes with its HTML, its Reply-To and the bare sender address', async () => {
  const received: unknown[] = []

  await sendWith(
    fakeBinding((message) => {
      received.push(message)

      return Promise.resolve({ messageId: 'abc@acme.dev' })
    }),
    {
      attachments: [],
      cc: [],
      from: { address: decodeEmail('no-reply@acme.dev'), name: '' },
      html: '<p>Hi</p>',
      inReplyTo: null,
      references: [],
      replyTo: decodeEmail('hello@acme.dev'),
      subject: 'Hello',
      text: '',
      to: [decodeEmail('sam@lee.co')]
    }
  )

  expect(received).toEqual([
    {
      attachments: [],
      cc: [],
      from: 'no-reply@acme.dev',
      headers: {},
      html: '<p>Hi</p>',
      replyTo: 'hello@acme.dev',
      subject: 'Hello',
      to: ['sam@lee.co']
    }
  ])
})

test('a new message has no threading headers and never sets Message-ID', async () => {
  const received: Record<string, unknown>[] = []

  await sendWith(
    fakeBinding((message) => {
      received.push(message as Record<string, unknown>)

      return Promise.resolve({ messageId: 'abc@acme.dev' })
    }),
    { ...mail, inReplyTo: null, references: [] }
  )

  expect(received.map((message) => message.headers)).toEqual([{}])
})

function headersFor(program: OutgoingMail) {
  const received: Record<string, unknown>[] = []

  return sendWith(
    fakeBinding((message) => {
      received.push(message as Record<string, unknown>)

      return Promise.resolve({ messageId: 'abc@acme.dev' })
    }),
    program
  ).then(() => received.map((message) => message.headers))
}

test('References keeps the first id and the last 10, so it stays short', async () => {
  const ids = Array.from({ length: 51 }, (_, index) => `<id-${index}@x>`)

  expect(
    await headersFor({ ...mail, inReplyTo: '<id-50@x>', references: ids })
  ).toEqual([
    {
      'In-Reply-To': '<id-50@x>',
      References: [ids[0], ...ids.slice(-10)].join(' ')
    }
  ])
})

test('References is sent with 11 ids or fewer as it is', async () => {
  const ids = Array.from({ length: 11 }, (_, index) => `<id-${index}@x>`)

  expect(
    await headersFor({ ...mail, inReplyTo: '<id-10@x>', references: ids })
  ).toEqual([{ 'In-Reply-To': '<id-10@x>', References: ids.join(' ') }])
})

test('References is sent without In-Reply-To when the parent has no id', async () => {
  expect(
    await headersFor({ ...mail, inReplyTo: null, references: ['<a@x>'] })
  ).toEqual([{ References: '<a@x>' }])
})

test('a message with only cc recipients is sent without to', async () => {
  const received: Record<string, unknown>[] = []

  await sendWith(
    fakeBinding((message) => {
      received.push(message as Record<string, unknown>)

      return Promise.resolve({ messageId: 'abc@acme.dev' })
    }),
    { ...mail, to: [] }
  )

  expect(received.map((message) => 'to' in message)).toEqual([false])
})

test('a daily quota error and a rate limit error are definite failures with their own reasons', async () => {
  expect<unknown>(
    await sendWith(failing('E_DAILY_LIMIT_EXCEEDED', 'limit'))
  ).toEqual({
    failure: new SendFailed({ reason: 'daily sending limit reached' })
  })
  expect<unknown>(
    await sendWith(failing('E_RATE_LIMIT_EXCEEDED', 'limit'))
  ).toEqual({
    failure: new SendFailed({ reason: 'sending rate limit reached' })
  })
})

test('a blocked recipient is a definite failure with its own reason', async () => {
  expect<unknown>(
    await sendWith(failing('E_RECIPIENT_SUPPRESSED', 'suppressed'))
  ).toEqual({
    failure: new SendFailed({ reason: 'an address is blocked by Cloudflare' })
  })
})

test('an error with a known rejection code is a definite failure with the reason the service gave', async () => {
  expect<unknown>(
    await sendWith(failing('E_RECIPIENT_NOT_ALLOWED', 'recipient not allowed'))
  ).toEqual({
    failure: new SendFailed({ reason: 'recipient not allowed' })
  })
})

test('a failed delivery may be partial, so it is an uncertain outcome', async () => {
  expect<unknown>(
    await sendWith(failing('E_DELIVERY_FAILED', 'could not deliver the email'))
  ).toEqual({
    failure: new SendUncertain({ reason: 'could not deliver the email' })
  })
})

test('an error without a known code, or a temporary one, is an uncertain outcome', async () => {
  expect<unknown>(await sendWith(failing(null, 'connection reset'))).toEqual({
    failure: new SendUncertain({ reason: 'connection reset' })
  })
  expect<unknown>(
    await sendWith(failing('E_INTERNAL_SERVER_ERROR', 'unavailable'))
  ).toEqual({ failure: new SendUncertain({ reason: 'unavailable' }) })
  expect<unknown>(
    await sendWith(failing('E_SOMETHING_NEW', 'what is this'))
  ).toEqual({ failure: new SendUncertain({ reason: 'what is this' }) })
})

test('a binding that does not answer fails after 30 seconds', async () => {
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.gen(function* () {
          return yield* (yield* MailSender).send(mail)
        }).pipe(
          Effect.provide(
            MailSenderCloudflare(fakeBinding(() => new Promise(() => {})))
          ),
          Effect.exit
        )
      )

      yield* TestClock.adjust('29 seconds')

      const early = fiber.pollUnsafe()

      yield* TestClock.adjust('2 seconds')

      return { early, exit: yield* Fiber.join(fiber) }
    }).pipe(Effect.provide(TestClock.layer()))
  )

  expect<unknown>(exit.early).toEqual(undefined)
  expect<unknown>(exit.exit).toEqual(
    Exit.fail(
      new SendUncertain({
        reason: 'the mail service did not answer within 30 seconds'
      })
    )
  )
})

test('the recording sender keeps its list in the layer, so builds do not share it', async () => {
  const count = () =>
    Effect.gen(function* () {
      yield* (yield* MailSender).send(mail)

      return (yield* (yield* SentMailLog).mails).length
    }).pipe(Effect.provide(Layer.fresh(MailSenderRecording)), Effect.runPromise)

  expect(await count()).toEqual(1)
  expect(await count()).toEqual(1)
})
