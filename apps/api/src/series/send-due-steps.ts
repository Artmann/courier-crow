import { stuckAfterMilliseconds } from '@couriercrow/core'
import { Clock, Duration, Effect, Option } from 'effect'

import { SeriesQueries } from '../database/series-queries'
import type { StepRow } from '../database/series-queries'
import { rateLimitReason } from '../sending/mail-sender'
import type { OutgoingMail } from '../sending/mail-sender'
import { withBrackets } from '../sending/outgoing-message'
import { RawMailStore } from '../storage/raw-mail-store'
import { stepBodyKeys, stuckStepReason } from './enrollment'
import {
  unsubscribeHeaders,
  unsubscribeUrl,
  withHtmlFooter,
  withTextFooter
} from './footer'
import { missingKeyReason, SeriesSender } from './series-sender'

// A run stays within D1's queries per invocation (queriesPerInvocation in
// @couriercrow/core). One step runs at most 16 statements: the claim, up to 9 to
// prepare it (an unsubscribe found then is 3 of them), up to 5 to record
// what came of it, and 1 more to put it back when that record failed. The
// start of a run is 7, plus 1 for each enrolment of a stuck step it gives up.
// 40 steps and 50 stuck steps: at most 697.
//
// The most steps one run sends. A run every 5 minutes that leaves some
// behind sends them in the next one.
const maxStepsPerRun = 40

// The most stuck steps one run gives up. The rest wait for the next run.
const maxStuckStepsPerRun = 50

// A step that may go out later (the provider's 429, or a step that could not
// be prepared) goes back to scheduled this much later, at most
// maxStepAttempts times (series-queries.ts). Then it fails.
export const retryDelayMilliseconds = 15 * 60_000

// The reason a step that could not be prepared fails with in the end.
export const notPreparedReason = 'could not be prepared'

// Reading one stored body may take this long.
const readTimeout = '20 seconds'

// A run claims no new step this long after it started, so it ends well
// before the next one and within the Cron Trigger's limits.
export const runDeadlineMilliseconds = 4 * 60_000

// What came of one claimed step.
// Blocked: the provider account is the problem (no key, a refused key or
// domain, a used-up quota). The step goes back as it was, series are
// paused, the run stops.
// Retry: it may go out later; it goes back 15 minutes later, counted. After
// the provider's rate limit the run stops too.
// Uncertain: recorded as failed and uncertain, and the run stops.
type Outcome =
  | { _tag: 'Blocked'; reason: string }
  | { _tag: 'Failed'; reason: string }
  | { _tag: 'Retry'; reason: string }
  | { _tag: 'Sent'; providerMessageId: string }
  | { _tag: 'Skipped'; reason?: string }
  | { _tag: 'Uncertain'; reason: string }

// A step this late is not sent any more: after a long outage a welcome a
// week late does more harm than good. Later steps go out on their own time.
export const tooLateMilliseconds = 7 * 24 * 60 * 60_000
export const tooLateReason = 'too late to send'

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

function readText(stream: ReadableStream): Effect.Effect<string, unknown> {
  return Effect.tryPromise(() => new Response(stream).text()).pipe(Effect.timeout(readTimeout))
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
      stuckStepReason,
      maxStuckStepsPerRun
    )

    counts.failed += stuck.length

    for (const enrollmentId of stuck) {
      yield* queries.finishIfDone(enrollmentId, yield* isoNow())
    }

    // A pause ends when its cause is gone: a missing key once there is one.
    // Other pauses end with the first send that works (record, below), or
    // when no step of an active enrolment is left to send.
    let seriesPause = yield* queries.seriesPause()

    if (
      Option.isSome(seriesPause) &&
      ((seriesPause.value.reason === missingKeyReason && sender.isReady) ||
        !(yield* queries.hasScheduledSteps()))
    ) {
      yield* queries.clearSeriesPause(yield* isoNow())
      seriesPause = Option.none()
    }

    // Without a key nothing could be sent: nothing is claimed, and nothing
    // of the backlog is used up. Series are paused only when a step is
    // waiting for it.
    if (!sender.isReady) {
      if (yield* queries.hasScheduledSteps()) {
        yield* queries.setSeriesPause({ reason: missingKeyReason, since: yield* isoNow() })
      }

      return counts
    }

    // Time spent paused does not make a step too late: while paused, no step
    // is skipped for it. After the last pause, a step due during it is late
    // from the moment the pause ended (max(due, end)); a step due before it
    // is late by the time before the pause plus the time since, so one that
    // was more than 7 days late when the pause began is still skipped.
    const isPaused = Option.isSome(seriesPause)
    const lastPause = Option.match(yield* queries.lastSeriesPause(), {
      onNone: () => null,
      onSome: (pause) => ({
        endedAt: Date.parse(pause.endedAt),
        startedAt: Date.parse(pause.startedAt)
      })
    })
    const lateness = (dueAt: number) => {
      if (
        lastPause === null ||
        Number.isNaN(lastPause.startedAt) ||
        Number.isNaN(lastPause.endedAt)
      ) {
        return now - dueAt
      }

      const paused = Math.max(
        0,
        Math.min(lastPause.endedAt, now) - Math.max(lastPause.startedAt, dueAt)
      )

      return now - dueAt - paused
    }
    const isTooLate = (step: StepRow) =>
      !isPaused && lateness(Date.parse(step.dueAt)) > tooLateMilliseconds

    const due = yield* queries.dueSteps(new Date(now).toISOString(), maxStepsPerRun)

    // Everything before the provider call: the enrolment, the app, the
    // bodies and the token. A failure here (storage, database, a defect)
    // means nothing went out, so the step may be tried again later.
    const prepare = (step: StepRow) =>
      Effect.gen(function* () {
        if (isTooLate(step)) {
          return { _tag: 'Skipped', reason: tooLateReason } satisfies Outcome
        }

        const enrollment = yield* queries.findEnrollmentById(step.enrollmentId)

        if (Option.isNone(enrollment) || enrollment.value.state !== 'active') {
          return { _tag: 'Skipped' } satisfies Outcome
        }

        const { appName, domain, to } = enrollment.value
        const app = yield* queries.findSeriesApp(appName)
        const series = Option.isSome(app) ? app.value.series : null

        if (series === null) {
          return {
            _tag: 'Failed',
            reason: `${appName} is no longer set up for series`
          } satisfies Outcome
        }

        const keys = stepBodyKeys(domain, step.enrollmentId, step.position)
        const html = yield* store.get(keys.html).pipe(Effect.timeout(readTimeout))
        const text = yield* store.get(keys.text).pipe(Effect.timeout(readTimeout))

        if (Option.isNone(html) || Option.isNone(text)) {
          return {
            _tag: 'Failed',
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
        const footedHtml =
          htmlBody === ''
            ? null
            : yield* Effect.promise(() => withHtmlFooter(htmlBody, series.postalAddress, url))
        const mail: OutgoingMail = {
          attachments: [],
          cc: [],
          from: { address: series.from, name: '' },
          headers: unsubscribeHeaders(options.hostname, appDomain, token),
          ...(footedHtml === null ? {} : { html: footedHtml }),
          inReplyTo: null,
          references: [],
          subject: step.subject,
          text: withTextFooter(textBody, series.postalAddress, url),
          to: [to]
        }

        // The last look before the send, so only the send itself is in the
        // race with a cancel or an unsubscribe.
        const current = yield* queries.findEnrollmentById(step.enrollmentId)

        if (Option.isNone(current) || current.value.state !== 'active') {
          return { _tag: 'Skipped' } satisfies Outcome
        }

        if (yield* queries.isSuppressed(appName, to)) {
          yield* queries.unsubscribe(appName, to, yield* isoNow())

          return { _tag: 'Skipped' } satisfies Outcome
        }

        return { _tag: 'Prepared', mail } as const
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning('A series step could not be prepared.', { cause, id: step.id }).pipe(
            Effect.as<Outcome>({ _tag: 'Retry', reason: notPreparedReason })
          )
        )
      )

    // Only the call to the provider can be interrupted; then the outcome is
    // uncertain. isProviderCalled: the mail went to the provider, so it may
    // have gone out whatever the outcome says.
    const deliver = (step: StepRow) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const prepared = yield* prepare(step)

          if (prepared._tag !== 'Prepared') {
            return { isProviderCalled: false, outcome: prepared }
          }

          const outcome = yield* restore(sender.send(prepared.mail)).pipe(
            Effect.match({
              onFailure: (failure): Outcome =>
                failure._tag === 'SendUncertain'
                  ? { _tag: 'Uncertain', reason: failure.reason }
                  : failure.isAccountProblem === true
                    ? { _tag: 'Blocked', reason: failure.reason }
                    : failure.reason === rateLimitReason
                      ? { _tag: 'Retry', reason: failure.reason }
                      : { _tag: 'Failed', reason: failure.reason },
              onSuccess: (sent): Outcome => ({
                _tag: 'Sent',
                providerMessageId: sent.providerMessageId
              })
            }),
            Effect.catchCause(() =>
              Effect.succeed<Outcome>({
                _tag: 'Uncertain',
                reason: 'the run ended before the mail service answered'
              })
            )
          )

          return { isProviderCalled: true, outcome }
        })
      )

    const record = (step: StepRow, queuedAt: string, outcome: Outcome) =>
      Effect.gen(function* () {
        switch (outcome._tag) {
          // A step goes back only while its enrolment is active; one that
          // was cancelled or unsubscribed during the send is skipped.
          case 'Blocked': {
            const isRescheduled = yield* queries.rescheduleStep({
              countAttempt: false,
              dueAt: step.dueAt,
              id: step.id,
              queuedAt
            })

            if (!isRescheduled && (yield* queries.skipStepOfEndedEnrollment(step.id, queuedAt))) {
              counts.skipped += 1
            }

            yield* queries.setSeriesPause({ reason: outcome.reason, since: yield* isoNow() })
            break
          }
          case 'Failed':
            counts.failed += 1
            yield* queries.markStepFailed(step.id, outcome.reason, false, queuedAt)
            break
          case 'Retry': {
            const isRescheduled = yield* queries.rescheduleStep({
              countAttempt: true,
              dueAt: new Date((yield* Clock.currentTimeMillis) + retryDelayMilliseconds).toISOString(),
              id: step.id,
              queuedAt
            })

            if (isRescheduled) {
              counts.postponed += 1
            } else if (yield* queries.skipStepOfEndedEnrollment(step.id, queuedAt)) {
              counts.skipped += 1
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
            yield* queries.clearSeriesPause(yield* isoNow())
            break
          case 'Skipped':
            counts.skipped += 1
            yield* queries.skipStep(step.id, queuedAt, outcome.reason ?? null)
            break
          case 'Uncertain':
            counts.failed += 1
            yield* queries.markStepFailed(step.id, outcome.reason, true, queuedAt)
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

      // What is left waits for the next run.
      if ((yield* Clock.currentTimeMillis) - now >= runDeadlineMilliseconds) {
        break
      }

      const queuedAt = yield* isoNow()

      // A claim that fails took nothing; the step waits for the next run.
      const isClaimed = yield* queries.claimStep(step.id, queuedAt).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning('A series step could not be claimed.', { cause, id: step.id }).pipe(
            Effect.as(false)
          )
        )
      )

      if (!isClaimed) {
        continue
      }

      const { isProviderCalled, outcome } = yield* deliver(step)

      hasSent = hasSent || outcome._tag !== 'Skipped'

      // A record that fails stops only this step. When the provider never
      // saw it, it goes back as it was, bound to its claim. Otherwise it
      // stays queued: it may have gone out, and the stuck rule ends it as
      // failed and uncertain.
      yield* record(step, queuedAt, outcome).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning('What came of a series step could not be saved.', {
            cause,
            id: step.id
          }).pipe(
            Effect.andThen(
              isProviderCalled
                ? Effect.void
                : queries
                    .rescheduleStep({
                      countAttempt: false,
                      dueAt: step.dueAt,
                      id: step.id,
                      queuedAt
                    })
                    .pipe(Effect.ignore)
            )
          )
        )
      )

      // The provider's account needs fixing, the provider may be down, or it
      // is limiting how fast we send: the rest waits for the next run.
      if (
        outcome._tag === 'Blocked' ||
        outcome._tag === 'Uncertain' ||
        (outcome._tag === 'Retry' && outcome.reason === rateLimitReason)
      ) {
        break
      }
    }

    return counts
  })
}
