import { describe, expect, test } from 'bun:test'
import { EmailAddress } from '@couriercrow/core'
import { Effect, Result, Schema } from 'effect'

import { MailSender } from '../sending/mail-sender'
import type { OutgoingMail } from '../sending/mail-sender'
import { MailSenderResend } from './resend-sender'
import type { Fetcher } from './resend-sender'

const email = Schema.decodeUnknownSync(EmailAddress)

const mail: OutgoingMail = {
  attachments: [],
  cc: [],
  from: { address: email('hello@acme.dev'), name: '' },
  headers: { 'List-Unsubscribe': '<https://mail.acme.dev/u/abc>' },
  html: '<p>Welcome</p>',
  inReplyTo: null,
  references: [],
  subject: 'Welcome',
  text: 'Welcome',
  to: [email('kim@example.com')]
}

interface Recorded {
  body: unknown
  headers: Record<string, string>
  method: string
  url: string
}

function fakeFetch(answer: () => Response | Promise<Response>) {
  const requests: Recorded[] = []

  const fetcher: Fetcher = async (url, init) => {
    const request = new Request(url, init)

    requests.push({
      body: JSON.parse(await request.text()) as unknown,
      headers: Object.fromEntries(request.headers.entries()),
      method: request.method,
      url: request.url
    })

    return answer()
  }

  return { fetcher, requests }
}

function send(fetcher: Fetcher, outgoing: OutgoingMail = mail) {
  return Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        return yield* (yield* MailSender).send(outgoing)
      }).pipe(Effect.provide(MailSenderResend({ apiKey: 're_test', fetch: fetcher })))
    )
  )
}

function failure(
  result: Result.Result<unknown, { _tag: string; isAccountProblem?: boolean | undefined; reason: string }>
) {
  return Result.isFailure(result)
    ? {
        _tag: result.failure._tag,
        ...(result.failure.isAccountProblem === true ? { isAccountProblem: true } : {}),
        reason: result.failure.reason
      }
    : 'succeeded'
}

describe('MailSenderResend', () => {
  test('posts the mail to Resend with the key, the headers and both bodies', async () => {
    const { fetcher, requests } = fakeFetch(() =>
      Response.json({ id: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794' })
    )
    const result = await send(fetcher)

    expect<unknown>(result).toEqual(
      Result.succeed({ providerMessageId: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794' })
    )
    expect(requests).toEqual([
      {
        body: {
          from: 'hello@acme.dev',
          headers: { 'List-Unsubscribe': '<https://mail.acme.dev/u/abc>' },
          html: '<p>Welcome</p>',
          subject: 'Welcome',
          text: 'Welcome',
          to: ['kim@example.com']
        },
        headers: {
          authorization: 'Bearer re_test',
          'content-type': 'application/json'
        },
        method: 'POST',
        url: 'https://api.resend.com/emails'
      }
    ])
  })

  test('sends a name with the address and a reply-to', async () => {
    const { fetcher, requests } = fakeFetch(() => Response.json({ id: 'x' }))

    await send(fetcher, {
      ...mail,
      from: { address: email('hello@acme.dev'), name: 'Acme' },
      replyTo: email('help@acme.dev')
    })

    expect(requests.map((request) => request.body)).toEqual([
      {
        from: 'Acme <hello@acme.dev>',
        headers: { 'List-Unsubscribe': '<https://mail.acme.dev/u/abc>' },
        html: '<p>Welcome</p>',
        reply_to: 'help@acme.dev',
        subject: 'Welcome',
        text: 'Welcome',
        to: ['kim@example.com']
      }
    ])
  })

  test.each([
    [
      422,
      { message: 'The `to` field is invalid.', name: 'validation_error', statusCode: 422 },
      { _tag: 'SendFailed', reason: 'The `to` field is invalid.' }
    ],
    [
      403,
      { message: 'The acme.dev domain is not verified.', name: 'validation_error', statusCode: 403 },
      { _tag: 'SendFailed', isAccountProblem: true, reason: 'The acme.dev domain is not verified.' }
    ],
    [
      401,
      'not json',
      { _tag: 'SendFailed', isAccountProblem: true, reason: 'Resend refused the mail (status 401)' }
    ],
    [
      429,
      { message: 'Too many requests.', name: 'rate_limit_exceeded', statusCode: 429 },
      { _tag: 'SendFailed', reason: 'sending rate limit reached' }
    ],
    [
      429,
      { message: 'Quota.', name: 'daily_quota_exceeded', statusCode: 429 },
      { _tag: 'SendFailed', isAccountProblem: true, reason: "Resend's sending quota is used up" }
    ],
    [
      429,
      { message: 'Quota.', name: 'monthly_quota_exceeded', statusCode: 429 },
      { _tag: 'SendFailed', isAccountProblem: true, reason: "Resend's sending quota is used up" }
    ],
    [
      429,
      { message: 'Something new.', name: 'some_new_limit', statusCode: 429 },
      { _tag: 'SendFailed', isAccountProblem: true, reason: 'Resend is refusing sends (HTTP 429)' }
    ],
    [
      429,
      'Too many requests',
      { _tag: 'SendFailed', isAccountProblem: true, reason: 'Resend is refusing sends (HTTP 429)' }
    ],
    [
      500,
      { message: 'Internal error.', name: 'application_error', statusCode: 500 },
      { _tag: 'SendUncertain', reason: 'Resend answered with status 500' }
    ],
    [
      503,
      'down',
      { _tag: 'SendUncertain', reason: 'Resend answered with status 503' }
    ]
  ])('status %p is %p', async (status, body, expected) => {
    const { fetcher } = fakeFetch(() =>
      typeof body === 'string'
        ? new Response(body, { status })
        : Response.json(body, { status })
    )

    expect(failure(await send(fetcher))).toEqual(expected)
  })

  test('a network error is uncertain', async () => {
    const { fetcher } = fakeFetch(() => {
      throw new TypeError('fetch failed')
    })

    expect(failure(await send(fetcher))).toEqual({
      _tag: 'SendUncertain',
      reason: 'could not reach Resend: fetch failed'
    })
  })

  test('an accepted mail whose answer cannot be read is sent, without an id', async () => {
    const { fetcher } = fakeFetch(() => new Response('', { status: 200 }))

    expect<unknown>(await send(fetcher)).toEqual(
      Result.succeed({ providerMessageId: 'unknown@resend' })
    )
  })

  test('gives the request a 30 second timeout and does not follow redirects', async () => {
    let signal: AbortSignal | null | undefined
    let redirect: RequestInit['redirect']

    const fetcher: Fetcher = (_url, init) => {
      signal = init.signal
      redirect = init.redirect

      return Promise.resolve(Response.json({ id: 'x' }))
    }

    await send(fetcher)

    expect([signal instanceof AbortSignal, redirect]).toEqual([true, 'manual'])
  })

  test('a request that times out is uncertain', async () => {
    const fetcher: Fetcher = () =>
      Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))

    expect(failure(await send(fetcher))).toEqual({
      _tag: 'SendUncertain',
      reason: 'Resend did not answer within 30 seconds'
    })
  })
})
