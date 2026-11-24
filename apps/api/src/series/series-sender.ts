import { Context, Effect, Layer } from 'effect'

import { MailSender, SendFailed } from '../sending/mail-sender'
import type { OutgoingMail, SendUncertain } from '../sending/mail-sender'
import { MailSenderResend } from './resend-sender'
import type { Fetcher } from './resend-sender'

export const missingKeyReason = 'RESEND_API_KEY is missing'

interface SeriesSenderShape {
  // False when the deployment has no provider key: enrolments are refused
  // and nothing is sent.
  isReady: boolean
  send: (
    mail: OutgoingMail
  ) => Effect.Effect<{ providerMessageId: string }, SendFailed | SendUncertain>
}

// The provider series go through. Cloudflare's sending is for transactional
// mail only, so this is never the send_email binding.
export class SeriesSender extends Context.Service<SeriesSender, SeriesSenderShape>()(
  'SeriesSender'
) {
  // Resend when the Worker secret RESEND_API_KEY is set, otherwise a sender
  // that is not ready.
  static fromKey(
    apiKey: string | undefined,
    fetcher?: Fetcher
  ): Layer.Layer<SeriesSender> {
    const key = (apiKey ?? '').trim()

    if (key === '') {
      return SeriesSenderMissing
    }

    return SeriesSenderFrom.pipe(
      Layer.provide(
        MailSenderResend(fetcher === undefined ? { apiKey: key } : { apiKey: key, fetch: fetcher })
      )
    )
  }
}

// Sends through whatever MailSender is in the context. For tests, with the
// recording sender.
export const SeriesSenderFrom: Layer.Layer<SeriesSender, never, MailSender> =
  Layer.effect(
    SeriesSender,
    Effect.gen(function* () {
      const sender = yield* MailSender

      return SeriesSender.of({ isReady: true, send: (mail) => sender.send(mail) })
    })
  )

export const SeriesSenderMissing: Layer.Layer<SeriesSender> = Layer.succeed(
  SeriesSender,
  SeriesSender.of({
    isReady: false,
    send: () => Effect.fail(new SendFailed({ isAccountProblem: true, reason: missingKeyReason }))
  })
)
