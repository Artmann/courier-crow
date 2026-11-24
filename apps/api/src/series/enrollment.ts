import { stuckAfterMilliseconds } from '@mailbox/core'
import type { DomainName, EmailAddress } from '@mailbox/core'
import { Effect } from 'effect'

import type { EnrollmentRow, StepRow } from '../database/series-queries'
import { dailyLimitReason, rateLimitReason } from '../sending/mail-sender'
import { RawMailStore } from '../storage/raw-mail-store'
import { monthlyLimitReason } from './resend-sender'
import { missingKeyReason } from './series-sender'

export const stuckStepReason = 'the send did not finish'

export function notSetUpMessage(app: string): string {
  return `${app} is not set up for series. Add series: { from, postalAddress } to the app in mail.config.ts and deploy.`
}

export const missingSecretMessage =
  'Series are not set up yet: RESEND_API_KEY is missing. Run mailbox set-secret RESEND_API_KEY.'

export const enrollmentGone =
  'This app has no enrolment with that key. Check the key.'

// One step as the app sent it, checked and cleaned. after is in
// milliseconds from the enrolment.
export interface StepContent {
  after: number
  html: string
  subject: string
  text: string
}

export interface EnrollmentContent {
  key: string
  series: string
  steps: readonly StepContent[]
  to: EmailAddress
}

// Where the HTML and the text of a step are kept: under the app's domain,
// never under a mailbox's prefix.
export function stepBodyKeys(domain: DomainName, enrollmentId: string, position: number) {
  const prefix = enrollmentBodyPrefix(domain, enrollmentId)

  return { html: `${prefix}${position}.html`, text: `${prefix}${position}.txt` }
}

export function enrollmentBodyPrefix(domain: DomainName, enrollmentId: string): string {
  return `series/${domain}/${enrollmentId}/`
}

// All bodies of an enrolment are written within this.
const storeTimeout = '20 seconds'

// Writes the HTML and the text of every step. Fails with the store's error,
// or when it takes longer than 20 seconds.
export function storeStepBodies(
  domain: DomainName,
  enrollmentId: string,
  steps: readonly StepContent[]
) {
  return Effect.gen(function* () {
    const store = yield* RawMailStore
    const encoder = new TextEncoder()

    yield* Effect.forEach(
      steps.flatMap((step, index) => {
        const keys = stepBodyKeys(domain, enrollmentId, index + 1)

        return [
          store.put(keys.html, encoder.encode(step.html)),
          store.put(keys.text, encoder.encode(step.text))
        ]
      }),
      (put) => put,
      { concurrency: 4, discard: true }
    ).pipe(
      Effect.timeoutOrElse({
        duration: storeTimeout,
        orElse: () =>
          Effect.fail(new Error('the bodies of an enrolment were not written within 20 seconds'))
      })
    )
  })
}

// SHA-256 over everything that makes the enrolment, so a key used again for
// a different one is caught. Times are relative to the enrolment, so a retry
// later has the same hash.
export function contentHash(content: EnrollmentContent): Effect.Effect<string> {
  const data = new TextEncoder().encode(
    JSON.stringify([
      content.series,
      content.to,
      content.steps.map((step) => [step.after, step.subject, step.html, step.text])
    ])
  )

  return Effect.promise(() => crypto.subtle.digest('SHA-256', data)).pipe(
    Effect.map((digest) =>
      [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('')
    )
  )
}

export function isStuck(step: StepRow, now: number): boolean {
  const queuedAt = step.queuedAt === null ? Number.NaN : Date.parse(step.queuedAt)

  return (
    step.state === 'queued' &&
    !Number.isNaN(queuedAt) &&
    now - queuedAt > stuckAfterMilliseconds
  )
}

// The step as it is to be read: one queued for more than 5 minutes has a
// send that never finished. It counts as failed, and as possibly sent.
export function readStep(step: StepRow, now: number): StepRow {
  return isStuck(step, now)
    ? { ...step, failureReason: stuckStepReason, isOutcomeUncertain: true, state: 'failed' }
    : step
}

// What happened to a failed step, for the app and the web app.
export function stepNotice(step: StepRow, to: string): string | null {
  if (step.state !== 'failed') {
    return null
  }

  if (step.isOutcomeUncertain) {
    return `We could not confirm that this mail to ${to} was sent. It is not sent again.`
  }

  const goesOn = 'This mail was not sent; the series goes on with its next step.'
  // A 429 is tried again 5 times, 15 minutes apart, before the step fails.
  const tried = 'also after 5 more tries 15 minutes apart'

  switch (step.failureReason) {
    case dailyLimitReason:
      return `Resend's daily sending limit for this account was reached, ${tried}. ${goesOn}`
    case missingKeyReason:
      return `RESEND_API_KEY is missing, so this mail was not sent. Run mailbox set-secret RESEND_API_KEY.`
    case monthlyLimitReason:
      return `Resend's monthly sending limit for this account was reached, ${tried}. ${goesOn}`
    case rateLimitReason:
      return `Resend was limiting how fast this account can send, ${tried}. ${goesOn}`
    default:
      return `This mail to ${to} was not sent: ${step.failureReason ?? 'the reason is unknown'}. The series goes on with its next step.`
  }
}

export function toEnrollmentResponse(
  enrollment: EnrollmentRow,
  steps: readonly StepRow[],
  now: number
) {
  return {
    createdAt: enrollment.createdAt,
    id: enrollment.id,
    key: enrollment.key,
    series: enrollment.seriesName,
    state: enrollment.state,
    steps: steps.map((stored) => {
      const step = readStep(stored, now)

      return {
        dueAt: step.dueAt,
        failureReason: step.failureReason,
        isOutcomeUncertain: step.isOutcomeUncertain,
        notice: stepNotice(step, enrollment.to),
        position: step.position,
        sentAt: step.sentAt,
        state: step.state,
        subject: step.subject
      }
    }),
    to: enrollment.to
  }
}
