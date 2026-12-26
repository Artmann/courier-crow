import type { SendEmail } from '@cloudflare/workers-types'
import type { EmailAddress } from '@couriercrow/core'
import { Context, Effect, Layer, Ref, Schema } from 'effect'

export interface OutgoingMail {
  attachments: readonly {
    content: Uint8Array
    contentType: string
    filename: string
  }[]
  cc: readonly EmailAddress[]
  // An empty name sends the bare address.
  from: { address: EmailAddress; name: string }
  // Extra headers. Only series mail has them (List-Unsubscribe).
  headers?: Readonly<Record<string, string>>

  // Only mail sent by apps has HTML. People's mail is plain text.
  html?: string
  inReplyTo: string | null
  references: readonly string[]
  replyTo?: EmailAddress
  subject: string
  text: string
  to: readonly EmailAddress[]
}

// isAccountProblem: the provider refused because of the account (a missing,
// wrong or revoked key, a domain it does not allow), not because of this
// mail. Nothing could have been sent; the same send works once it is fixed.
export class SendFailed extends Schema.TaggedError<SendFailed>()('SendFailed', {
  isAccountProblem: Schema.optional(Schema.Boolean),
  reason: Schema.String
}) {}

// The send ended in a way that does not show whether the provider accepted
// the mail: a timeout, a network error, an error without a known code. The
// message is saved as failed, but retrying it may send it twice.
export class SendUncertain extends Schema.TaggedError<SendUncertain>()(
  'SendUncertain',
  { reason: Schema.String }
) {}

// The reasons a provider's quota and rate limit errors are turned into. The
// handler recognises them and answers with their messages.
export const blockedAddressReason = 'an address is blocked by Cloudflare'
export const dailyLimitReason = 'daily sending limit reached'
export const rateLimitReason = 'sending rate limit reached'

interface MailSenderShape {
  // Fails with SendFailed when the provider definitely refused the mail, and
  // with SendUncertain when it is not known. The id is the provider's, as the
  // provider wrote it. The caller adds the angle brackets when they are
  // missing.
  send: (
    mail: OutgoingMail
  ) => Effect.Effect<
    { providerMessageId: string },
    SendFailed | SendUncertain
  >
}

export class MailSender extends Context.Service<MailSender, MailSenderShape>()(
  'MailSender'
) {}

interface SentMailLogShape {
  // Runs at the start of every send, before it is answered. For tests that
  // need something to happen while a message is being sent.
  duringSend: (effect: Effect.Effect<void> | null) => Effect.Effect<void>
  // Makes the next sends fail with this reason. "refused" is a definite
  // refusal, "blocked" a refusal because of the account. "uncertain" keeps
  // the mail, as a provider that accepted it and then did not answer would.
  // Null makes them work again.
  failWith: (
    reason: string | null,
    kind?: 'blocked' | 'refused' | 'uncertain'
  ) => Effect.Effect<void>
  // The mails that were accepted, or may have been.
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
      const failure = yield* Ref.make<{
        kind: 'blocked' | 'refused' | 'uncertain'
        reason: string
      } | null>(null)
      const hook = yield* Ref.make<Effect.Effect<void> | null>(null)
      const mails = yield* Ref.make<readonly OutgoingMail[]>([])

      return Context.make(
        MailSender,
        MailSender.of({
          send: (mail) =>
            Effect.gen(function* () {
              const beforeSend = yield* Ref.get(hook)

              if (beforeSend !== null) {
                yield* beforeSend
              }

              const failing = yield* Ref.get(failure)

              if (failing?.kind === 'refused' || failing?.kind === 'blocked') {
                return yield* Effect.fail(
                  new SendFailed({
                    ...(failing.kind === 'blocked' ? { isAccountProblem: true } : {}),
                    reason: failing.reason
                  })
                )
              }

              const sent = yield* Ref.updateAndGet(mails, (list) => [
                ...list,
                mail
              ])

              if (failing !== null) {
                return yield* Effect.fail(
                  new SendUncertain({ reason: failing.reason })
                )
              }

              // No angle brackets, like some providers answer.
              return { providerMessageId: `recorded-${sent.length}@recording.test` }
            })
        })
      ).pipe(
        Context.add(
          SentMailLog,
          SentMailLog.of({
            duringSend: (effect) => Ref.set(hook, effect),
            failWith: (reason, kind = 'refused') =>
              Ref.set(failure, reason === null ? null : { kind, reason }),
            mails: Ref.get(mails)
          })
        )
      )
    })
  )

const sendTimeout = '30 seconds'

// Email Service codes that say the service looked at the message and refused
// it, so it was not sent. Any other code, no code, and E_INTERNAL_SERVER_ERROR
// (temporarily unavailable) do not show whether the mail went out.
// E_DELIVERY_FAILED is left out on purpose: the docs only say "could not
// deliver the email", which may be a partial delivery to several recipients.
// Its meaning is unconfirmed, so it counts as uncertain.
const refusalCodes = new Set([
  'E_ACCOUNT_SUSPENDED',
  'E_CONTENT_TOO_LARGE',
  'E_EMAIL_SENDING_NOT_READY',
  'E_FIELD_MISSING',
  'E_HEADER_NAME_INVALID',
  'E_HEADER_NOT_ALLOWED',
  'E_HEADER_USE_API_FIELD',
  'E_HEADER_VALUE_INVALID',
  'E_HEADER_VALUE_TOO_LONG',
  'E_HEADERS_TOO_LARGE',
  'E_HEADERS_TOO_MANY',
  'E_RECIPIENT_NOT_ALLOWED',
  'E_RECIPIENT_PLAN_RESTRICTED',
  'E_SENDER_DOMAIN_NOT_AVAILABLE',
  'E_SENDER_DOMAIN_NOT_CONFIGURED',
  'E_SENDER_NOT_VERIFIED',
  'E_TOO_MANY_ATTACHMENTS',
  'E_TOO_MANY_RECIPIENTS',
  'E_VALIDATION_ERROR'
])

function classify(error: unknown): SendFailed | SendUncertain {
  const code = errorCode(error)

  if (code === 'E_DAILY_LIMIT_EXCEEDED') {
    return new SendFailed({ reason: dailyLimitReason })
  }

  if (code === 'E_RATE_LIMIT_EXCEEDED') {
    return new SendFailed({ reason: rateLimitReason })
  }

  if (code === 'E_RECIPIENT_SUPPRESSED') {
    return new SendFailed({ reason: blockedAddressReason })
  }

  return code !== null && refusalCodes.has(code)
    ? new SendFailed({ reason: errorMessage(error) })
    : new SendUncertain({ reason: errorMessage(error) })
}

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

// The ids kept from the end of References. With the first one, a reply in a
// long thread carries 11 ids at most: up to 51 ids of up to 998 characters
// could be refused as a header that is too long. RFC 5322 allows leaving out
// the middle.
const maxLastReferences = 10

function threadingHeaders(mail: OutgoingMail): Record<string, string> {
  const references =
    mail.references.length > maxLastReferences + 1
      ? [mail.references[0] ?? '', ...mail.references.slice(-maxLastReferences)]
      : [...mail.references]

  return {
    ...(mail.inReplyTo === null ? {} : { 'In-Reply-To': mail.inReplyTo }),
    ...(references.length === 0 ? {} : { References: references.join(' ') })
  }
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
              from:
                mail.from.name === ''
                  ? mail.from.address
                  : { email: mail.from.address, name: mail.from.name },
              headers: threadingHeaders(mail),
              ...(mail.html === undefined ? {} : { html: mail.html }),
              ...(mail.replyTo === undefined ? {} : { replyTo: mail.replyTo }),
              subject: mail.subject,
              // The binding wants HTML or text. Empty text goes as none.
              ...(mail.text === '' && mail.html !== undefined
                ? {}
                : { text: mail.text })
            }),
          catch: classify
        }).pipe(
          Effect.map((result) => ({ providerMessageId: result.messageId })),
          Effect.timeoutOrElse({
            duration: sendTimeout,
            orElse: () =>
              Effect.fail(
                new SendUncertain({
                  reason: 'the mail service did not answer within 30 seconds'
                })
              )
          })
        )
    })
  )
