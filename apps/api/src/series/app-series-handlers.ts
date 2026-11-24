import { EmailAddress } from '@mailbox/core'
import { Clock, Effect, Option, Schema } from 'effect'
import { HttpApiBuilder } from 'effect/http-api'

import { Api } from '../api'
import { ReadingQueries } from '../database/reading-queries'
import { SeriesQueries } from '../database/series-queries'
import { TransactionalQueries } from '../database/transactional-queries'
import { answerFailures as answerFailuresOf, Forbidden, NotFound } from '../http-errors'
import { Identity } from '../identity/identity'
import { requirePerson } from '../identity/require-access'
import { RawMailStore } from '../storage/raw-mail-store'
import { stepBodyKeys, toEnrollmentResponse } from './enrollment'

const appGone = 'This app does not exist. Check mail.config.ts.'
const enrollmentGone = 'This enrolment does not exist. Check the link.'

const decodeEmailAddress = Schema.decodeUnknownOption(EmailAddress)

export const AppSeriesHandlers = HttpApiBuilder.group(
  Api,
  'appSeries',
  Effect.fn(function* (handlers) {
    const identity = yield* Identity
    const apps = yield* TransactionalQueries
    const queries = yield* SeriesQueries
    const reading = yield* ReadingQueries
    const store = yield* RawMailStore

    const answerFailures = <Value, Failure, Requirements>(
      effect: Effect.Effect<Value, Failure, Requirements>
    ) =>
      answerFailuresOf(effect).pipe(
        Effect.provideService(Identity, identity),
        Effect.provideService(ReadingQueries, reading)
      )

    // The app's name and the person, checked like the app's log: an unknown
    // app is a 404, an app the person does not view a 403.
    const openApp = (name: string) =>
      Effect.gen(function* () {
        const person = yield* requirePerson
        const app = yield* apps.findAppForViewer(name, person.email)

        if (Option.isNone(app)) {
          return yield* Effect.fail(new NotFound({ message: appGone }))
        }

        if (!app.value.isViewer) {
          return yield* Effect.fail(
            new Forbidden({
              message: `You cannot view the log of ${name}. Ask the owner to add you to its viewers in mail.config.ts.`
            })
          )
        }

        return { name, person: person.email }
      })

    const readBody = (key: string) =>
      Effect.gen(function* () {
        const body = yield* store.get(key)

        return Option.isNone(body)
          ? null
          : yield* Effect.promise(() => new Response(body.value).text())
      })

    return handlers.handleAll({
      enrollmentDetails: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const { name } = yield* openApp(params.name)
            const found = yield* queries.findEnrollmentById(params.id)

            if (Option.isNone(found) || found.value.appName !== name) {
              return yield* Effect.fail(new NotFound({ message: enrollmentGone }))
            }

            const enrollment = found.value
            const steps = yield* queries.stepsOf(enrollment.id)
            const answer = toEnrollmentResponse(
              enrollment,
              steps,
              yield* Clock.currentTimeMillis
            )

            return {
              ...answer,
              isBodyExpired: enrollment.isBodyExpired,
              steps: yield* Effect.forEach(answer.steps, (step) =>
                Effect.gen(function* () {
                  if (enrollment.isBodyExpired) {
                    return { ...step, html: null, text: null }
                  }

                  const keys = stepBodyKeys(enrollment.domain, enrollment.id, step.position)

                  return {
                    ...step,
                    html: yield* readBody(keys.html),
                    text: yield* readBody(keys.text)
                  }
                })
              )
            }
          })
        ),

      listEnrollments: ({ params, query }) =>
        answerFailures(
          Effect.gen(function* () {
            const { name } = yield* openApp(params.name)
            const page = yield* queries.listEnrollments({
              appName: name,
              cursor: query.cursor ?? null,
              state: query.state ?? 'all'
            })

            return {
              enrollments: page.enrollments.map((enrollment) => ({
                createdAt: enrollment.createdAt,
                id: enrollment.id,
                key: enrollment.key,
                nextStepAt: enrollment.state === 'active' ? enrollment.nextStepAt : null,
                series: enrollment.seriesName,
                state: enrollment.state,
                to: enrollment.to
              })),
              nextCursor: page.nextCursor
            }
          })
        ),

      listSuppressions: ({ params, query }) =>
        answerFailures(
          Effect.gen(function* () {
            const { name } = yield* openApp(params.name)

            return yield* queries.listSuppressions(name, query.cursor ?? null)
          })
        ),

      removeSuppression: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const { name, person } = yield* openApp(params.name)
            const address = decodeEmailAddress(params.address.trim())

            // An address that cannot be suppressed has nothing to remove.
            if (Option.isSome(address)) {
              yield* queries.removeSuppression(
                name,
                address.value,
                person,
                new Date(yield* Clock.currentTimeMillis).toISOString()
              )
            }
          })
        )
    })
  })
)
