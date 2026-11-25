import {
  Change,
  EmailAddress,
  maxChangesPerRequest,
  tooManyChangesMessage
} from '@couriercrow/core'
import { Clock, Effect, Option, Schema } from 'effect'
import { HttpApiBuilder } from 'effect/http-api'

import { Api } from '../api'
import { AppVersion } from '../app-version'
import { DirectoryRepository } from '../database/directory-repository'
import {
  answerFailures as answerFailuresOf,
  Conflict,
  NotFound,
  Unprocessable
} from '../http-errors'
import { Identity } from '../identity/identity'
import { requireDeployClient } from '../identity/require-deploy-client'
import { SeriesQueries } from '../database/series-queries'
import { SeriesSender } from '../series/series-sender'
import { RawMailStore } from '../storage/raw-mail-store'
import { purgeMailboxAndMail } from './purge-mailbox'

const notValid =
  'The change list is not valid. Update the Courier Crow CLI and API to the same version.'

const decodeChanges = Schema.decodeUnknownOption(Schema.Array(Change))
const decodeEmailAddress = Schema.decodeUnknownOption(EmailAddress)

// The body is { changes: [...] }. Anything else gives undefined, which is not
// a valid list.
function listOf(body: unknown): unknown {
  if (typeof body === 'object' && body !== null && 'changes' in body) {
    return body.changes
  }

  return undefined
}

export const AdministrationHandlers = HttpApiBuilder.group(
  Api,
  'administration',
  Effect.fn(function* (handlers) {
    const directory = yield* DirectoryRepository
    const identity = yield* Identity
    const series = yield* SeriesQueries
    const seriesSender = yield* SeriesSender
    const store = yield* RawMailStore
    const version = yield* AppVersion

    // The services are taken once, when the routes are built.
    const answerFailures = <Value, Failure, Requirements>(
      effect: Effect.Effect<Value, Failure, Requirements>
    ) =>
      answerFailuresOf(effect).pipe(
        Effect.provideService(DirectoryRepository, directory),
        Effect.provideService(Identity, identity),
        Effect.provideService(RawMailStore, store)
      )

    return handlers.handleAll({
      applyChanges: ({ payload }) =>
        answerFailures(
          Effect.gen(function* () {
            yield* requireDeployClient

            const list = listOf(payload)

            // Each change runs at most 3 statements, so a list this long
            // stays within D1's queries per invocation.
            if (Array.isArray(list) && list.length > maxChangesPerRequest) {
              return yield* Effect.fail(
                new Unprocessable({ message: tooManyChangesMessage })
              )
            }

            const changes = decodeChanges(list)

            if (Option.isNone(changes)) {
              return yield* Effect.fail(new Unprocessable({ message: notValid }))
            }

            yield* directory.applyChanges(changes.value).pipe(
              Effect.catchTag('MailboxBeingPurged', (error) =>
                Effect.fail(
                  new Conflict({
                    message: `${error.address} is being purged and cannot be restored. Run purge again to finish, then add the mailbox as new.`
                  })
                )
              )
            )
          })
        ),

      purgeMailbox: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            yield* requireDeployClient

            const doesNotExist = new NotFound({
              message: `${params.address} does not exist. Check the address.`
            })
            const address = decodeEmailAddress(params.address)

            if (Option.isNone(address)) {
              return yield* Effect.fail(doesNotExist)
            }

            const state = yield* directory.findMailbox(address.value)

            if (Option.isNone(state)) {
              return yield* Effect.fail(doesNotExist)
            }

            if (state.value === 'active') {
              return yield* Effect.fail(
                new Conflict({
                  message: `${address.value} is still active. Remove it from mail.config.ts and deploy before purging.`
                })
              )
            }

            return yield* purgeMailboxAndMail(address.value)
          })
        ),

      state: () =>
        answerFailures(
          Effect.gen(function* () {
            yield* requireDeployClient

            const page = yield* series.unsubscribePageStatus(yield* Clock.currentTimeMillis)

            return {
              ...(yield* directory.currentState()),
              hasEnrollments: page.hasEnrollments,
              hasSeriesProviderKey: seriesSender.isReady,
              unsubscribePageNeededUntil: page.neededUntil
            }
          })
        ),

      version: () =>
        answerFailures(
          Effect.gen(function* () {
            yield* requireDeployClient

            return { version }
          })
        )
    })
  })
)
