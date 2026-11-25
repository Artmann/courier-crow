import { expect, test } from 'bun:test'
import { EmailAddress } from '@couriercrow/core'
import { Effect, Result, Schema } from 'effect'

import type { Fetcher } from './resend-sender'
import { SeriesSender } from './series-sender'

const email = Schema.decodeUnknownSync(EmailAddress)

const mail = {
  attachments: [],
  cc: [],
  from: { address: email('hello@acme.dev'), name: '' },
  inReplyTo: null,
  references: [],
  subject: 'Welcome',
  text: 'Welcome',
  to: [email('kim@example.com')]
}

function useSender(apiKey: string | undefined, fetcher: Fetcher) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const sender = yield* SeriesSender
      const result = yield* Effect.result(sender.send(mail))

      return {
        isReady: sender.isReady,
        result: Result.isSuccess(result) ? 'sent' : result.failure.reason
      }
    }).pipe(Effect.provide(SeriesSender.fromKey(apiKey, fetcher)))
  )
}

test('without RESEND_API_KEY the sender is not ready and sends nothing', async () => {
  const calls: string[] = []
  const fetcher: Fetcher = (url) => {
    calls.push(url)

    return Promise.resolve(Response.json({ id: 'x' }))
  }

  expect([await useSender(undefined, fetcher), await useSender('  ', fetcher)]).toEqual([
    { isReady: false, result: 'RESEND_API_KEY is missing' },
    { isReady: false, result: 'RESEND_API_KEY is missing' }
  ])
  expect(calls).toEqual([])
})

test('with RESEND_API_KEY it sends through Resend', async () => {
  const keys: (string | null)[] = []
  const fetcher: Fetcher = (_url, init) => {
    keys.push(new Headers(init.headers).get('authorization'))

    return Promise.resolve(Response.json({ id: 'x' }))
  }

  expect(await useSender(' re_live ', fetcher)).toEqual({ isReady: true, result: 'sent' })
  expect(keys).toEqual(['Bearer re_live'])
})
