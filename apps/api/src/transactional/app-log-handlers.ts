import { stripControlCharacters, stuckAfterMilliseconds } from '@couriercrow/core'
import { Clock, Effect, Option } from 'effect'
import { HttpApiBuilder } from 'effect/http-api'

import { Api } from '../api'
import { DeliveryProblemQueries, providerIdsOf } from '../database/delivery-problem-queries'
import { ReadingQueries } from '../database/reading-queries'
import { TransactionalQueries } from '../database/transactional-queries'
import { answerFailures as answerFailuresOf, Forbidden, NotFound } from '../http-errors'
import { Identity } from '../identity/identity'
import { requirePerson } from '../identity/require-access'
import { RawMailStore } from '../storage/raw-mail-store'
import { bodyKeys, readRow, toMessageResponse } from './transactional-message'

const appGone = 'This app does not exist. Check mail.config.ts.'
const messageGone = 'This message does not exist. Check the id.'
const maxSearchLength = 200

export const AppLogHandlers = HttpApiBuilder.group(
  Api,
  'appLog',
  Effect.fn(function* (handlers) {
    const identity = yield* Identity
    const problems = yield* DeliveryProblemQueries
    const queries = yield* TransactionalQueries
    const reading = yield* ReadingQueries
    const store = yield* RawMailStore

    const answerFailures = <Value, Failure, Requirements>(
      effect: Effect.Effect<Value, Failure, Requirements>
    ) =>
      answerFailuresOf(effect).pipe(
        Effect.provideService(Identity, identity),
        Effect.provideService(ReadingQueries, reading)
      )

    // The app's name, checked against the caller: an unknown app is a 404,
    // an app the person does not view a 403.
    const openLog = (name: string) =>
      Effect.gen(function* () {
        const person = yield* requirePerson
        const app = yield* queries.findAppForViewer(name, person.email)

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

        return name
      })

    // A stored body, or null when it is not there.
    const readBody = (key: string) =>
      Effect.gen(function* () {
        const body = yield* store.get(key)

        return Option.isNone(body)
          ? null
          : yield* Effect.promise(() => new Response(body.value).text())
      })

    return handlers.handleAll({
      appMessage: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const name = yield* openLog(params.name)
            const found = yield* queries.findById(params.id)

            if (Option.isNone(found) || found.value.appName !== name) {
              return yield* Effect.fail(new NotFound({ message: messageGone }))
            }

            const row = readRow(found.value, yield* Clock.currentTimeMillis)
            const keys = bodyKeys(row.from, row.id)

            return {
              ...toMessageResponse(
                row,
                yield* problems.findByProviderIds(providerIdsOf([row]))
              ),
              html: row.isBodyExpired ? null : yield* readBody(keys.html),
              isBodyExpired: row.isBodyExpired,
              text: row.isBodyExpired ? null : yield* readBody(keys.text)
            }
          })
        ),

      listAppMessages: ({ params, query }) =>
        answerFailures(
          Effect.gen(function* () {
            const name = yield* openLog(params.name)
            const now = yield* Clock.currentTimeMillis
            const search = [...stripControlCharacters(query.search ?? '').trim()]
              .slice(0, maxSearchLength)
              .join('')
            const page = yield* queries.listMessages({
              appName: name,
              cursor: query.cursor ?? null,
              search: search === '' ? null : search,
              state: query.state ?? 'all',
              stuckBefore: new Date(now - stuckAfterMilliseconds).toISOString()
            })

            return {
              messages: page.messages.map((message) => {
                const row = readRow(message, now)

                return {
                  createdAt: row.createdAt,
                  deliveryProblemKind: message.deliveryProblemKind,
                  id: row.id,
                  isOutcomeUncertain: row.isOutcomeUncertain,
                  state: row.state,
                  subject: row.subject,
                  templateName: row.templateName,
                  to: row.to
                }
              }),
              nextCursor: page.nextCursor
            }
          })
        ),

      listApps: () =>
        answerFailures(
          Effect.gen(function* () {
            const person = yield* requirePerson

            return { apps: yield* queries.appsOf(person.email) }
          })
        )
    })
  })
)
