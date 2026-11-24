import { stuckAfterMilliseconds } from '@mailbox/core'
import { Clock, Duration, Effect, Option } from 'effect'

import { SeriesQueries } from '../database/series-queries'
import type { StepRow } from '../database/series-queries'
import { dailyLimitReason, rateLimitReason } from '../sending/mail-sender'
import { withBrackets } from '../sending/outgoing-message'
import { RawMailStore } from '../storage/raw-mail-store'
import { stepBodyKeys, stuckStepReason } from './enrollment'
import {
  unsubscribeHeaders,
  unsubscribeUrl,
  withHtmlFooter,
  withTextFooter
} from './footer'
import { monthlyLimitReason } from './resend-sender'
import { SeriesSender } from './series-sender'

// The most steps one run sends. A run every 5 minutes that leaves some
// behind sends them in the next one.
const maxStepsPerRun = 100

// A step the provider refused with a 429 (its rate limit or a quota) goes
// back to scheduled this much later, at most this many times. Then it fails.
// No other failure is tried again.
export const rateLimitDelayMilliseconds = 15 * 60_000
export const maxRateLimitAttempts = 5

const rateLimitReasons = new Set<string>([dailyLimitReason, monthlyLimitReason, rateLimitReason])

type Outcome =
  | { _tag: 'Failed'; isOutcomeUncertain: boolean; reason: string }
  | { _tag: 'RateLimited'; reason: string }
  | { _tag: 'Sent'; providerMessageId: string }
  | { _tag: 'Skipped' }

const base32Alphabet = 'abcdefghijklmnopqrstuvwxyz234567'

// 32 random bytes in lower-case base32 without padding: 52 characters. The
// case carries nothing, so a server that changes the case of the mailto
// address cannot break the token, and unsubscribe+<token> is 64 characters,
// the longest local part RFC 5321 allows.
export function newUnsubscribeToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  let bits = 0
  let value = 0
  let token = ''

  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8

    while (bits >= 5) {
      token += base32Alphabet[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }

  if (bits > 0) {
    token += base32Alphabet[(value << (5 - bits)) & 31]
  }

  return token
}

function readText(stream: ReadableStream): Effect.Effect<string> {
  return Effect.promise(() => new Response(stream).text())
}

// Run by the Cron Trigger every 5 minutes. Each due step is claimed with one
// conditional update, so a step goes out once even when two runs overlap.
// After the claim the enrolment and the suppression list are read again: a
// cancel or an unsubscribe that came in between stops the step. A step whose
// send never finished stays queued; after 5 minutes it counts as failed and
// uncertain and is never sent again.
export function sendDueSteps(options: {
  // The app's hostname, for the unsubscribe page.
  hostname: string
  // A pause between two sends, to stay within the provider's rate limit.
  pauseBetweenSends: Duration.Input
}) {
  return Effect.gen(function* () {
    const queries = yield* SeriesQueries
    const sender = yield* SeriesSender
    const store = yield* RawMailStore
    const counts = { failed: 0, postponed: 0, sent: 0, skipped: 0 }

    const isoNow = () =>
      Clock.currentTimeMillis.pipe(Effect.map((time) => new Date(time).toISOString()))

    const now = yield* Clock.currentTimeMillis
    const stuck = yield* queries.giveUpStuckSteps(
      new Date(now - stuckAfterMilliseconds).toISOString(),
      stuckStepReason
    )

    counts.failed += stuck.length

    for (const enrollmentId of stuck) {
      yield* queries.finishIfDone(enrollmentId, yield* isoNow())
    }

    const due = yield* queries.dueSteps(new Date(now).toISOString(), maxStepsPerRun)

    // What came of one claimed step. Nothing is sent unless the enrolment is
    // still active, the address is not suppressed, and the app still has
    // series settings.
    const deliver = (step: StepRow) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const enrollment = yield* queries.findEnrollmentById(step.enrollmentId)

          if (Option.isNone(enrollment) || enrollment.value.state !== 'active') {
            return { _tag: 'Skipped' } satisfies Outcome
          }

          const { appName, domain, to } = enrollment.value

          if (yield* queries.isSuppressed(appName, to)) {
            yield* queries.unsubscribe(appName, to, yield* isoNow())

            return { _tag: 'Skipped' } satisfies Outcome
          }

          const app = yield* queries.findSeriesApp(appName)
          const series = Option.isSome(app) ? app.value.series : null

          if (series === null) {
            return {
              _tag: 'Failed',
              isOutcomeUncertain: false,
              reason: `${appName} is no longer set up for series`
            } satisfies Outcome
          }

          const keys = stepBodyKeys(domain, step.enrollmentId, step.position)
          const html = yield* store.get(keys.html)
          const text = yield* store.get(keys.text)

          if (Option.isNone(html) || Option.isNone(text)) {
            return {
              _tag: 'Failed',
              isOutcomeUncertain: false,
              reason: 'the content of this mail is no longer stored'
            } satisfies Outcome
          }

          const htmlBody = yield* readText(html.value)
          const textBody = yield* readText(text.value)
          const appDomain = Option.isSome(app) ? app.value.domain : domain
          const token = yield* queries.ensureToken(
            appName,
            to,
            newUnsubscribeToken(),
            yield* isoNow()
          )
          const url = unsubscribeUrl(options.hostname, token)

          return yield* restore(
            sender.send({
              attachments: [],
              cc: [],
              from: { address: series.from, name: '' },
              headers: unsubscribeHeaders(options.hostname, appDomain, token),
              ...(htmlBody === ''
                ? {}
                : { html: withHtmlFooter(htmlBody, series.postalAddress, url) }),
              inReplyTo: null,
              references: [],
              subject: step.subject,
              text: withTextFooter(textBody, series.postalAddress, url),
              to: [to]
            })
          ).pipe(
            Effect.match({
              onFailure: (failure): Outcome =>
                failure._tag === 'SendFailed' && rateLimitReasons.has(failure.reason)
                  ? { _tag: 'RateLimited', reason: failure.reason }
                  : {
                      _tag: 'Failed',
                      isOutcomeUncertain: failure._tag === 'SendUncertain',
                      reason: failure.reason
                    },
              onSuccess: (sent): Outcome => ({
                _tag: 'Sent',
                providerMessageId: sent.providerMessageId
              })
            }),
            Effect.catchCause(() =>
              Effect.succeed<Outcome>({
                _tag: 'Failed',
                isOutcomeUncertain: true,
                reason: 'the run ended before the mail service answered'
              })
            )
          )
        })
      )

    const record = (step: StepRow, queuedAt: string, outcome: Outcome) =>
      Effect.gen(function* () {
        switch (outcome._tag) {
          case 'Failed':
            counts.failed += 1
            yield* queries.markStepFailed(
              step.id,
              outcome.reason,
              outcome.isOutcomeUncertain,
              queuedAt
            )
            break
          case 'RateLimited': {
            const isPostponed = yield* queries.postponeStep(
              step.id,
              new Date((yield* Clock.currentTimeMillis) + rateLimitDelayMilliseconds).toISOString(),
              queuedAt,
              maxRateLimitAttempts
            )

            if (isPostponed) {
              counts.postponed += 1
            } else {
              counts.failed += 1
              yield* queries.markStepFailed(step.id, outcome.reason, false, queuedAt)
            }

            break
          }
          case 'Sent':
            counts.sent += 1
            yield* queries.markStepSent(
              step.id,
              withBrackets(outcome.providerMessageId),
              yield* isoNow(),
              queuedAt
            )
            break
          case 'Skipped':
            counts.skipped += 1
            yield* queries.skipStep(step.id, queuedAt)
            break
        }

        yield* queries.finishIfDone(step.enrollmentId, yield* isoNow())
      })

    const pause = Duration.toMillis(options.pauseBetweenSends)
    let hasSent = false

    for (const step of due) {
      // The pause comes before the claim, so a claimed step is sent at once.
      if (hasSent && pause > 0) {
        yield* Effect.sleep(pause)
      }

      const queuedAt = yield* isoNow()

      if (!(yield* queries.claimStep(step.id, queuedAt))) {
        continue
      }

      const outcome = yield* deliver(step)

      hasSent = hasSent || outcome._tag !== 'Skipped'
      yield* record(step, queuedAt, outcome)
    }

    return counts
  })
}
