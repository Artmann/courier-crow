import {
  EmailAddress,
  enrollmentMessages,
  findStepsProblem,
  keyReusedMessage,
  parseDuration,
  sendLimits,
  seriesLimits,
  seriesProviderMessage
} from '@couriercrow/core'
import { Clock, Effect, Option, Schema } from 'effect'
import { HttpApiBuilder } from 'effect/http-api'

import { Api } from '../api'
import { SeriesQueries } from '../database/series-queries'
import type { EnrollmentRow, SeriesAppRow } from '../database/series-queries'
import {
  answerFailures as answerFailuresOf,
  Forbidden,
  NotFound,
  PayloadTooLarge,
  Unprocessable
} from '../http-errors'
import { Identity, unknownClientMessage } from '../identity/identity'
import { requireSendingApp } from '../identity/require-sending-app'
import { cleanLine, textBytes } from '../sending/outgoing-message'
import { RawMailStore } from '../storage/raw-mail-store'
import {
  contentHash,
  enrollmentBodyPrefix,
  enrollmentGone,
  missingSecretMessage,
  notSetUpMessage,
  storeStepBodies,
  toEnrollmentResponse
} from './enrollment'
import type { EnrollmentContent, StepContent } from './enrollment'
import { SeriesSender } from './series-sender'

const decodeEmailAddress = Schema.decodeUnknownOption(EmailAddress)

// The control characters, and the line and paragraph separators.
const lineBreakPattern = /[\p{Cc}\p{Zl}\p{Zp}]/u

interface EnrollBody {
  key?: string | undefined
  series?: string | undefined
  steps: readonly { after: string; html: string; subject: string; text: string }[]
  to: string
}

function refuse(message: string) {
  return Effect.fail(new Unprocessable({ message }))
}

// The checks on what an app enrols, in the order the design lists them.
function readEnrollment(body: EnrollBody) {
  return Effect.gen(function* () {
    const key = (body.key ?? '').trim()

    if (key === '') {
      return yield* refuse(enrollmentMessages.missingKey)
    }

    if ([...key].length > seriesLimits.keyLength) {
      return yield* refuse(enrollmentMessages.keyTooLong)
    }

    if (lineBreakPattern.test(key)) {
      return yield* refuse('The key must fit on one line.')
    }

    const series = cleanLine(body.series ?? '')

    if (series === '') {
      return yield* refuse(enrollmentMessages.missingSeries)
    }

    if ([...series].length > seriesLimits.nameLength) {
      return yield* refuse(enrollmentMessages.seriesTooLong)
    }

    const to = decodeEmailAddress(body.to.trim())

    if (Option.isNone(to)) {
      return yield* refuse(`"${body.to}" is not a valid email address. Check it and try again.`)
    }

    const problem = findStepsProblem(body.steps)

    if (problem !== undefined) {
      return yield* refuse(problem)
    }

    const steps: StepContent[] = []

    for (const [index, step] of body.steps.entries()) {
      const position = index + 1
      const subject = cleanLine(step.subject)

      if (subject.length > sendLimits.subjectLength) {
        return yield* refuse(
          `The subject of step ${position} is too long. Keep it to ${sendLimits.subjectLength} characters or fewer.`
        )
      }

      if (step.html === '' && step.text === '') {
        return yield* refuse(`Step ${position} is empty. Give it HTML, text or both.`)
      }

      for (const [part, bytes] of [
        ['HTML', textBytes(step.html)],
        ['text', textBytes(step.text)]
      ] as const) {
        if (bytes > sendLimits.htmlBytes) {
          return yield* Effect.fail(
            new PayloadTooLarge({
              message: `Step ${position} is too large (${Math.ceil(bytes / 1000)} KB of ${part}). Keep each of HTML and text under ${sendLimits.htmlBytes / 1000} KB.`
            })
          )
        }
      }

      steps.push({
        after: parseDuration(step.after) ?? 0,
        html: step.html,
        subject,
        text: step.text
      })
    }

    return { key, series, steps, to: to.value } satisfies EnrollmentContent
  })
}

export const SeriesHandlers = HttpApiBuilder.group(
  Api,
  'series',
  Effect.fn(function* (handlers) {
    const identity = yield* Identity
    const queries = yield* SeriesQueries
    const seriesSender = yield* SeriesSender
    const store = yield* RawMailStore

    const answerFailures = <Value, Failure, Requirements>(
      effect: Effect.Effect<Value, Failure, Requirements>
    ) => answerFailuresOf(effect).pipe(Effect.provideService(Identity, identity))

    const answer = (enrollment: EnrollmentRow) =>
      Effect.gen(function* () {
        const steps = yield* queries.stepsOf(enrollment.id)

        return toEnrollmentResponse(enrollment, steps, yield* Clock.currentTimeMillis)
      })

    const findOwn = (appName: string, key: string) =>
      Effect.gen(function* () {
        const found = yield* queries.findEnrollmentByKey(appName, key)

        if (Option.isNone(found)) {
          return yield* Effect.fail(new NotFound({ message: enrollmentGone }))
        }

        return found.value
      })

    // The app that calls, which must still be declared.
    const callingApp = Effect.gen(function* () {
      const { name } = yield* requireSendingApp
      const app = yield* queries.findSeriesApp(name)

      if (Option.isNone(app)) {
        return yield* Effect.fail(new Forbidden({ message: unknownClientMessage }))
      }

      return app.value
    })

    // An enrolment that has a row with this key already.
    const existing = (app: SeriesAppRow, content: EnrollmentContent, hash: string) =>
      Effect.gen(function* () {
        const found = yield* findOwn(app.name, content.key)

        if (found.contentHash !== hash) {
          return yield* refuse(keyReusedMessage(content.key))
        }

        return yield* answer(found)
      })

    // Bodies first, then the steps, then the enrolment row, which makes it
    // exist. Nothing here is interrupted half way by a client that leaves.
    const create = (app: SeriesAppRow, content: EnrollmentContent, hash: string) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const id = crypto.randomUUID()
          const now = yield* Clock.currentTimeMillis
          const isSuppressed = yield* queries.isSuppressed(app.name, content.to)

          // Nothing will be sent to a suppressed address, so its content is
          // not kept.
          if (!isSuppressed) {
            yield* storeStepBodies(app.domain, id, content.steps).pipe(
              Effect.provideService(RawMailStore, store)
            )
          }
          yield* queries.insertSteps(
            content.steps.map((step, index) => ({
              createdAt: new Date(now).toISOString(),
              dueAt: new Date(now + step.after).toISOString(),
              enrollmentId: id,
              id: crypto.randomUUID(),
              position: index + 1,
              state: isSuppressed ? 'skipped' : 'scheduled',
              subject: step.subject
            }))
          )

          const isClaimed = yield* queries.claimEnrollment({
            appName: app.name,
            contentHash: hash,
            createdAt: new Date(now).toISOString(),
            domain: app.domain,
            id,
            key: content.key,
            seriesName: content.series,
            state: isSuppressed ? 'unsubscribed' : 'active',
            to: content.to
          })

          if (!isClaimed) {
            // Another request made the enrolment first: this one's rows and
            // bodies go.
            yield* queries.deleteOrphanSteps(id)
            yield* store
              .deleteByPrefix(enrollmentBodyPrefix(app.domain, id), 100)
              .pipe(Effect.ignore)

            return yield* existing(app, content, hash)
          }

          return yield* answer(
            yield* queries.findEnrollmentById(id).pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.die(new Error('A claimed enrolment has no row.')),
                  onSome: Effect.succeed
                })
              )
            )
          )
        })
      )

    return handlers.handleAll({
      cancelEnrollment: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const app = yield* callingApp

            yield* findOwn(app.name, params.key)
            yield* queries.cancel(
              app.name,
              params.key,
              new Date(yield* Clock.currentTimeMillis).toISOString()
            )

            return yield* answer(yield* findOwn(app.name, params.key))
          })
        ),

      enroll: ({ payload }) =>
        answerFailures(
          Effect.gen(function* () {
            const app = yield* callingApp

            if (app.provider === null) {
              return yield* refuse(seriesProviderMessage)
            }

            if (app.series === null) {
              return yield* refuse(notSetUpMessage(app.name))
            }

            if (!seriesSender.isReady) {
              return yield* refuse(missingSecretMessage)
            }

            const content = yield* readEnrollment(payload)
            const hash = yield* contentHash(content)
            const found = yield* queries.findEnrollmentByKey(app.name, content.key)

            if (Option.isSome(found)) {
              return yield* existing(app, content, hash)
            }

            return yield* create(app, content, hash)
          })
        ),

      getEnrollment: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const app = yield* callingApp

            return yield* answer(yield* findOwn(app.name, params.key))
          })
        )
    })
  })
)
