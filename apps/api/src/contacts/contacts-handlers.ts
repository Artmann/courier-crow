import {
  characterCount,
  contactNotFoundMessage,
  isContactStatus,
  notAStatusMessage,
  outreachLimits,
  outreachMessages
} from '@couriercrow/core'
import type { ContactStatus, EmailAddress } from '@couriercrow/core'
import { Clock, Effect, Option } from 'effect'
import { HttpServerResponse } from 'effect/http'
import { HttpApiBuilder } from 'effect/http-api'

import { Api } from '../api'
import { ContactQueries } from '../database/contact-queries'
import type { ContactChange, ContactFilter } from '../database/contact-queries'
import { DirectoryRepository } from '../database/directory-repository'
import { ReadingQueries } from '../database/reading-queries'
import { normalizedAddress } from '../database/stored-address'
import {
  answerFailures as answerFailuresOf,
  Conflict,
  NotFound,
  Unprocessable
} from '../http-errors'
import { Identity } from '../identity/identity'
import { requireAccess, requireActive, requirePerson } from '../identity/require-access'
import { contentDisposition } from '../reading/reading-handlers'
import { contactsCsvStream } from './contacts-csv'

const day = 24 * 60 * 60 * 1000
// The export reads this many contacts at a time: at most 20 pages of one
// statement each for the largest export (outreachLimits.exportRows), well
// within D1's queries per invocation.
const exportPageSize = 500
const defaultWaitingDays = 5
const maxWaitingDays = 365

const waitingDaysMessage = 'Waiting days must be a whole number from 1 to 365.'

function notAFilterMessage(value: string): string {
  return `"${value}" is not a filter. Use all, waiting, replied or status:<status>.`
}

function readStatus(value: string): Effect.Effect<ContactStatus, Unprocessable> {
  return isContactStatus(value)
    ? Effect.succeed(value)
    : Effect.fail(new Unprocessable({ message: notAStatusMessage(value) }))
}

// The filter of a list or an export, from the query.
function readFilter(query: {
  filter?: string | undefined
  waitingDays?: string | undefined
}): Effect.Effect<ContactFilter, Unprocessable> {
  return Effect.gen(function* () {
    const filter = query.filter ?? 'all'

    if (filter === 'all') {
      return { _tag: 'all' } as const
    }

    if (filter === 'replied') {
      return { _tag: 'replied' } as const
    }

    if (filter === 'waiting') {
      const days =
        query.waitingDays === undefined ? defaultWaitingDays : Number(query.waitingDays)

      if (!Number.isInteger(days) || days < 1 || days > maxWaitingDays) {
        return yield* Effect.fail(new Unprocessable({ message: waitingDaysMessage }))
      }

      const now = yield* Clock.currentTimeMillis

      return {
        _tag: 'waiting',
        lastSentBefore: new Date(now - days * day).toISOString()
      } as const
    }

    if (filter.startsWith('status:')) {
      return {
        _tag: 'status',
        status: yield* readStatus(filter.slice('status:'.length))
      } as const
    }

    return yield* Effect.fail(new Unprocessable({ message: notAFilterMessage(filter) }))
  })
}

function readSearch(search: string | undefined): string | null {
  const trimmed = search?.trim() ?? ''

  return trimmed === '' ? null : trimmed
}

// contacts-hello-acme.dev.csv: letters, digits, dots and dashes only.
function exportFilename(mailbox: EmailAddress): string {
  return `contacts-${mailbox.replaceAll(/[^a-z0-9.-]/gi, '-')}.csv`
}

export const ContactsHandlers = HttpApiBuilder.group(
  Api,
  'contacts',
  Effect.fn(function* (handlers) {
    const contacts = yield* ContactQueries
    const directory = yield* DirectoryRepository
    const identity = yield* Identity
    const reading = yield* ReadingQueries

    const answerFailures = <Value, Failure, Requirements>(
      effect: Effect.Effect<Value, Failure, Requirements>
    ) =>
      answerFailuresOf(effect).pipe(
        Effect.provideService(DirectoryRepository, directory),
        Effect.provideService(Identity, identity),
        Effect.provideService(ReadingQueries, reading)
      )

    const openMailbox = (address: string) =>
      Effect.gen(function* () {
        const person = yield* requirePerson
        const mailbox = yield* requireAccess(person, address)

        return { mailbox, person }
      })

    const findContact = (mailbox: EmailAddress, value: string) =>
      Effect.gen(function* () {
        const address = normalizedAddress(value)
        const found = yield* contacts.findContact(mailbox, address)

        if (Option.isNone(found)) {
          return yield* Effect.fail(
            new NotFound({ message: contactNotFoundMessage(address) })
          )
        }

        return found.value
      })

    return handlers.handleAll({
      contact: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const { mailbox } = yield* openMailbox(params.address)
            const contact = yield* findContact(mailbox, params.contactAddress)

            return {
              contact,
              threads: yield* contacts.threadsOf(mailbox, contact.address)
            }
          })
        ),

      exportContacts: ({ params, query }) =>
        answerFailures(
          Effect.gen(function* () {
            const { mailbox } = yield* openMailbox(params.address)
            // The export is taken as of this moment: the count and every
            // page leave out mail that comes in while it runs, so no contact
            // is skipped or repeated and the list cannot grow past the
            // limit it was checked against.
            const asOf = new Date(yield* Clock.currentTimeMillis).toISOString()
            const exported = {
              asOf,
              filter: yield* readFilter(query),
              mailbox,
              search: readSearch(query.search)
            }
            const count = yield* contacts.countContacts(exported, outreachLimits.exportRows + 1)

            if (count > outreachLimits.exportRows) {
              return yield* Effect.fail(
                new Unprocessable({ message: outreachMessages.exportTooLarge })
              )
            }

            // Pages are read as the download goes. One that fails ends the
            // download early; the browser shows it as failed.
            const body = contactsCsvStream(
              (cursor) =>
                Effect.runPromise(
                  contacts.listContacts({ ...exported, cursor }, exportPageSize).pipe(
                    Effect.tapCause((cause) =>
                      Effect.logWarning('A page of a contacts export could not be read.', cause)
                    )
                  )
                ),
              { maxRows: outreachLimits.exportRows }
            )

            return HttpServerResponse.raw(body, {
              contentType: 'text/csv; charset=utf-8',
              headers: {
                'cache-control': 'private, no-store',
                'content-disposition': contentDisposition(exportFilename(mailbox)),
                'x-content-type-options': 'nosniff'
              }
            })
          })
        ),

      listContacts: ({ params, query }) =>
        answerFailures(
          Effect.gen(function* () {
            const { mailbox } = yield* openMailbox(params.address)

            return yield* contacts.listContacts({
              cursor: query.cursor ?? null,
              filter: yield* readFilter(query),
              mailbox,
              search: readSearch(query.search)
            })
          })
        ),

      outreachToday: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const { mailbox } = yield* openMailbox(params.address)
            const now = yield* Clock.currentTimeMillis
            const startOfDay = new Date(now - (now % day)).toISOString()

            return {
              newAddressesToday: yield* contacts.countNewAddressesSince(mailbox, startOfDay)
            }
          })
        ),

      updateContact: ({ params, payload }) =>
        answerFailures(
          Effect.gen(function* () {
            const { mailbox, person } = yield* openMailbox(params.address)

            yield* requireActive(mailbox, 'changing its contacts')

            const status =
              payload.status === undefined ? undefined : yield* readStatus(payload.status)

            if (
              payload.note !== undefined &&
              characterCount(payload.note) > outreachLimits.noteLength
            ) {
              return yield* Effect.fail(
                new Unprocessable({ message: outreachMessages.noteTooLong })
              )
            }

            if (payload.note !== undefined && payload.noteUpdatedAt === undefined) {
              return yield* Effect.fail(
                new Unprocessable({ message: outreachMessages.noteWithoutTime })
              )
            }

            const contact = yield* findContact(mailbox, params.contactAddress)
            const change: ContactChange | null =
              payload.note !== undefined
                ? {
                    note: payload.note,
                    noteUpdatedAt: payload.noteUpdatedAt ?? null,
                    ...(status === undefined ? {} : { status })
                  }
                : status === undefined
                  ? null
                  : { status }

            if (
              change !== null &&
              (yield* contacts.saveNote(mailbox, contact.address, change, person.email)) ===
                'changed'
            ) {
              return yield* Effect.fail(
                new Conflict({ message: outreachMessages.changedWhileEditing })
              )
            }

            return yield* findContact(mailbox, contact.address)
          })
        )
    })
  })
)
