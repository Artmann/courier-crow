import {
  characterCount,
  outreachLimits,
  outreachMessages,
  snippetNameTakenMessage,
  snippetTooLongMessage,
  stripControlCharacters
} from '@couriercrow/core'
import type { EmailAddress } from '@couriercrow/core'
import { Effect, Option } from 'effect'
import { HttpApiBuilder } from 'effect/http-api'

import { Api } from '../api'
import { DirectoryRepository } from '../database/directory-repository'
import { ReadingQueries } from '../database/reading-queries'
import { SnippetQueries } from '../database/snippet-queries'
import {
  answerFailures as answerFailuresOf,
  Conflict,
  NotFound,
  Unprocessable
} from '../http-errors'
import { Identity } from '../identity/identity'
import { requireAccess, requireActive, requirePerson } from '../identity/require-access'

const snippetGone = 'This snippet no longer exists. Refresh the list.'

// The name is one line, trimmed, with each run of spaces made one space, so
// two names that look the same are the same (the database compares them
// without regard to case). The text is kept as written.
function readSnippet(body: { name: string; text: string }) {
  return Effect.gen(function* () {
    const name = stripControlCharacters(body.name, ' ').trim().replaceAll(/\s+/g, ' ')

    if (name === '') {
      return yield* Effect.fail(
        new Unprocessable({ message: outreachMessages.snippetNameMissing })
      )
    }

    if (characterCount(name) > outreachLimits.snippetNameLength) {
      return yield* Effect.fail(
        new Unprocessable({ message: outreachMessages.snippetNameTooLong })
      )
    }

    const length = characterCount(body.text)

    if (length > outreachLimits.snippetTextLength) {
      return yield* Effect.fail(
        new Unprocessable({ message: snippetTooLongMessage(length) })
      )
    }

    return { name, text: body.text }
  })
}

export const SnippetsHandlers = HttpApiBuilder.group(
  Api,
  'snippets',
  Effect.fn(function* (handlers) {
    const directory = yield* DirectoryRepository
    const identity = yield* Identity
    const queries = yield* SnippetQueries
    const reading = yield* ReadingQueries

    const answerFailures = <Value, Failure, Requirements>(
      effect: Effect.Effect<Value, Failure, Requirements>
    ) =>
      answerFailuresOf(effect).pipe(
        Effect.provideService(DirectoryRepository, directory),
        Effect.provideService(Identity, identity),
        Effect.provideService(ReadingQueries, reading)
      )

    // The mailbox, checked against the caller, for a change to its snippets.
    const openForWriting = (address: string) =>
      Effect.gen(function* () {
        const person = yield* requirePerson
        const mailbox = yield* requireAccess(person, address)

        yield* requireActive(mailbox, 'changing its snippets')

        return { mailbox, person }
      })

    const reload = (mailbox: EmailAddress, id: string) =>
      Effect.gen(function* () {
        const found = yield* queries.findSnippet(mailbox, id)

        if (Option.isNone(found)) {
          return yield* Effect.fail(new NotFound({ message: snippetGone }))
        }

        return found.value
      })

    return handlers.handleAll({
      createSnippet: ({ params, payload }) =>
        answerFailures(
          Effect.gen(function* () {
            const { mailbox, person } = yield* openForWriting(params.address)
            const snippet = yield* readSnippet(payload)
            const id = crypto.randomUUID()
            const result = yield* queries.createSnippet({
              ...snippet,
              id,
              mailbox,
              person: person.email
            })

            if (result === 'nameTaken') {
              return yield* Effect.fail(
                new Conflict({ message: snippetNameTakenMessage(snippet.name) })
              )
            }

            return yield* reload(mailbox, id)
          })
        ),

      deleteSnippet: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const { mailbox } = yield* openForWriting(params.address)

            yield* queries.deleteSnippet(mailbox, params.id)
          })
        ),

      listSnippets: ({ params, query }) =>
        answerFailures(
          Effect.gen(function* () {
            const person = yield* requirePerson
            const mailbox = yield* requireAccess(person, params.address)
            const search = query.search?.trim() ?? ''

            return yield* queries.listSnippets({
              cursor: query.cursor ?? null,
              mailbox,
              search: search === '' ? null : search
            })
          })
        ),

      updateSnippet: ({ params, payload }) =>
        answerFailures(
          Effect.gen(function* () {
            const { mailbox, person } = yield* openForWriting(params.address)
            const snippet = yield* readSnippet(payload)
            const result = yield* queries.updateSnippet({
              ...snippet,
              id: params.id,
              mailbox,
              person: person.email,
              seen: payload.updatedAt
            })

            if (result === 'changed') {
              return yield* Effect.fail(
                new Conflict({ message: outreachMessages.changedWhileEditing })
              )
            }

            if (result === 'nameTaken') {
              return yield* Effect.fail(
                new Conflict({ message: snippetNameTakenMessage(snippet.name) })
              )
            }

            if (result === 'notFound') {
              return yield* Effect.fail(new NotFound({ message: snippetGone }))
            }

            return yield* reload(mailbox, params.id)
          })
        )
    })
  })
)
