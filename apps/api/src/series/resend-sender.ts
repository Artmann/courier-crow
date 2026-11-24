import { Effect, Layer, Option, Schema } from 'effect'

import {
  MailSender,
  rateLimitReason,
  SendFailed,
  SendUncertain
} from '../sending/mail-sender'
import type { OutgoingMail } from '../sending/mail-sender'

// Resend's send endpoint: https://resend.com/docs/api-reference/emails/send-email
const endpoint = 'https://api.resend.com/emails'
const timeoutMilliseconds = 30_000

// A daily or monthly quota is about the account, not this mail: series pause
// until it renews, and nothing of the backlog is used up.
export const quotaReason = "Resend's sending quota is used up"

// A 429 whose body names neither the rate limit nor a quota: Resend is
// refusing for a reason this code does not know, so series pause like for
// a quota and nothing of the backlog is used up.
export const refusingReason = 'Resend is refusing sends (HTTP 429)'

// Resend's error body: { statusCode, name, message }.
const errorBody = Schema.Struct({
  message: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String)
})
const successBody = Schema.Struct({ id: Schema.String })

const decodeErrorBody = Schema.decodeUnknownOption(errorBody)
const decodeSuccessBody = Schema.decodeUnknownOption(successBody)

function addressOf(mail: OutgoingMail): string {
  return mail.from.name === ''
    ? mail.from.address
    : `${mail.from.name} <${mail.from.address}>`
}

function bodyOf(mail: OutgoingMail) {
  return {
    ...(mail.cc.length === 0 ? {} : { cc: [...mail.cc] }),
    from: addressOf(mail),
    ...(mail.headers === undefined ? {} : { headers: { ...mail.headers } }),
    ...(mail.html === undefined ? {} : { html: mail.html }),
    ...(mail.replyTo === undefined ? {} : { reply_to: mail.replyTo }),
    subject: mail.subject,
    text: mail.text,
    to: [...mail.to]
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return JSON.parse(await response.text()) as unknown
  } catch {
    return undefined
  }
}

// A 4xx answer is a refusal: Resend looked at the mail and did not take it.
// 429 is a refusal too: only a body that names the rate limit
// (rate_limit_exceeded) is the rate limit's reason, a counted retry; a
// used-up quota, and a 429 that cannot be read or names something else, are
// account problems. A 5xx answer, a network error and a timeout do not show
// whether the mail went out.
async function outcomeOf(
  response: Response
): Promise<{ providerMessageId: string } | SendFailed | SendUncertain> {
  const body = await readJson(response)

  if (response.ok) {
    const success = decodeSuccessBody(body)

    // Resend took the mail. Without an id the log cannot link it, but it
    // was sent.
    return {
      providerMessageId:
        Option.isSome(success) && success.value.id !== ''
          ? success.value.id
          : 'unknown@resend'
    }
  }

  if (response.status >= 500 || response.status < 400) {
    return new SendUncertain({
      reason: `Resend answered with status ${response.status}`
    })
  }

  const detail = Option.getOrUndefined(decodeErrorBody(body))
  const name = detail?.name
  const message = detail?.message

  if (response.status === 429) {
    if (name === 'rate_limit_exceeded') {
      return new SendFailed({ reason: rateLimitReason })
    }

    return new SendFailed({
      isAccountProblem: true,
      reason:
        name === 'daily_quota_exceeded' || name === 'monthly_quota_exceeded'
          ? quotaReason
          : refusingReason
    })
  }

  // 401 and 403 are about the key or the domain, not this mail.
  return new SendFailed({
    ...(response.status === 401 || response.status === 403 ? { isAccountProblem: true } : {}),
    reason:
      message === undefined || message.trim() === ''
        ? `Resend refused the mail (status ${response.status})`
        : message.trim()
  })
}

function isTimeout(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  )
}

// The part of fetch the sender uses. Tests pass their own.
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>

// Sends through Resend's HTTP API with the deployment's key. The key is only
// ever put in the Authorization header.
export const MailSenderResend = (options: {
  apiKey: string
  fetch?: Fetcher
}): Layer.Layer<MailSender> => {
  const fetcher: Fetcher = options.fetch ?? ((url, init) => fetch(url, init))

  return Layer.succeed(
    MailSender,
    MailSender.of({
      send: (mail) =>
        Effect.tryPromise({
          try: async () => {
            const response = await fetcher(endpoint, {
              body: JSON.stringify(bodyOf(mail)),
              headers: {
                authorization: `Bearer ${options.apiKey}`,
                'content-type': 'application/json'
              },
              method: 'POST',
              // The key goes only to Resend's own address, never on to where
              // a redirect points.
              redirect: 'manual',
              signal: AbortSignal.timeout(timeoutMilliseconds)
            })

            return await outcomeOf(response)
          },
          catch: (error) =>
            new SendUncertain({
              reason: isTimeout(error)
                ? 'Resend did not answer within 30 seconds'
                : `could not reach Resend: ${
                    error instanceof Error && error.message !== ''
                      ? error.message
                      : 'unknown error'
                  }`
            })
        }).pipe(
          Effect.flatMap((outcome) =>
            outcome instanceof SendFailed || outcome instanceof SendUncertain
              ? Effect.fail(outcome)
              : Effect.succeed(outcome)
          )
        )
    })
  )
}
