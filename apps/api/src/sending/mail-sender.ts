import type { SendEmail } from '@cloudflare/workers-types'
import type { EmailAddress } from '@mailbox/core'
import { Context, Effect, Layer, Ref, Schema } from 'effect'

export interface OutgoingMail {
  attachments: readonly {
    content: Uint8Array
    contentType: string
    filename: string
  }[]
  cc: readonly EmailAddress[]
  from: { address: EmailAddress; name: string }
  inReplyTo: string | null
  references: readonly string[]
  subject: string
  text: string
  to: readonly EmailAddress[]
}

export class SendFailed extends Schema.TaggedError<SendFailed>()('SendFailed', {
  reason: Schema.String
}) {}

// The reason a provider's quota or rate limit error is turned into. The
// handler recognises it and answers with the spec's message.
export const dailyLimitReason = 'daily sending limit reached'

interface MailSenderShape {
  // The provider's message id, as the provider wrote it. The caller adds the
  // angle brackets when they are missing.
  send: (
    mail: OutgoingMail
  ) => Effect.Effect<{ providerMessageId: string }, SendFailed>
}

export class MailSender extends Context.Service<MailSender, MailSenderShape>()(
  'MailSender'
) {}

interface SentMailLogShape {
  // Makes the next sends fail with this reason. Null makes them work again.
  failWith: (reason: string | null) => Effect.Effect<void>
  mails: Effect.Effect<readonly OutgoingMail[]>
}

// What MailSenderRecording saw. For tests.
export class SentMailLog extends Context.Service<
  SentMailLog,
  SentMailLogShape
>()('SentMailLog') {}

// Keeps what it was asked to send instead of sending it. The list lives in the
// layer, so every build starts empty.
export const MailSenderRecording: Layer.Layer<MailSender | SentMailLog> =
  Layer.effectContext(
    Effect.gen(function* () {
      const failure = yield* Ref.make<string | null>(null)
      const mails = yield* Ref.make<readonly OutgoingMail[]>([])

      return Context.make(
        MailSender,
        MailSender.of({
          send: (mail) =>
            Effect.gen(function* () {
              const reason = yield* Ref.get(failure)

              if (reason !== null) {
                return yield* Effect.fail(new SendFailed({ reason }))
              }

              const sent = yield* Ref.updateAndGet(mails, (list) => [
                ...list,
                mail
              ])

              // No angle brackets, like some providers answer.
              return { providerMessageId: `recorded-${sent.length}@recording.test` }
            })
        })
      ).pipe(
        Context.add(
          SentMailLog,
          SentMailLog.of({
            failWith: (reason) => Ref.set(failure, reason),
            mails: Ref.get(mails)
          })
        )
      )
    })
  )

const sendTimeout = '30 seconds'

// Email Service error codes for the sending quota and the sending rate.
const limitCodes = new Set(['E_DAILY_LIMIT_EXCEEDED', 'E_RATE_LIMIT_EXCEEDED'])

function errorCode(error: unknown): string | null {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : null
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message !== ''
    ? error.message
    : 'the mail service refused the message'
}

// Sends through the send_email binding. Message-ID is not set: the platform
// refuses it and answers with the id it made.
export const MailSenderCloudflare = (
  binding: SendEmail
): Layer.Layer<MailSender> =>
  Layer.succeed(
    MailSender,
    MailSender.of({
      send: (mail) =>
        Effect.tryPromise({
          try: () =>
            binding.send({
              attachments: mail.attachments.map((attachment) => ({
                content: attachment.content,
                disposition: 'attachment' as const,
                filename: attachment.filename,
                type: attachment.contentType
              })),
              ...(mail.to.length === 0
                ? { cc: [...mail.cc] }
                : { cc: [...mail.cc], to: [...mail.to] }),
              from: { email: mail.from.address, name: mail.from.name },
              headers:
                mail.inReplyTo === null
                  ? {}
                  : {
                      'In-Reply-To': mail.inReplyTo,
                      References: [...mail.references].join(' ')
                    },
              subject: mail.subject,
              text: mail.text
            }),
          catch: (error) =>
            new SendFailed({
              reason: limitCodes.has(errorCode(error) ?? '')
                ? dailyLimitReason
                : errorMessage(error)
            })
        }).pipe(
          Effect.map((result) => ({ providerMessageId: result.messageId })),
          Effect.timeoutOrElse({
            duration: sendTimeout,
            orElse: () =>
              Effect.fail(
                new SendFailed({
                  reason: 'the mail service did not answer within 30 seconds'
                })
              )
          })
        )
    })
  )
