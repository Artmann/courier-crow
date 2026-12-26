import type { ThreadId } from '@couriercrow/core'
import { Effect, Option } from 'effect'
import { HttpServerResponse } from 'effect/http'
import { HttpApiBuilder } from 'effect/http-api'

import { Api } from '../api'
import { Branding } from '../branding'
import { DeliveryProblemQueries, providerIdsOf } from '../database/delivery-problem-queries'
import { ReadingQueries } from '../database/reading-queries'
import { ThreadRepository } from '../database/thread-repository'
import { TransactionalQueries } from '../database/transactional-queries'
import { answerFailures as answerFailuresOf, NotFound } from '../http-errors'
import { safeContentType } from '../http/content-type'
import { Identity } from '../identity/identity'
import { requireAccess, requirePerson } from '../identity/require-access'
import { failureNotice } from '../sending/failure-notice'
import { RawMailStore } from '../storage/raw-mail-store'
import { FindSiteIcon } from './site-icon'

const allThreadsPageSize = 200
const domainNotFound = 'You have no mailbox at this domain.'
const fileGone = 'This file is no longer available.'
const messageGone =
  'This message no longer exists. Go back to the mailbox and refresh.'
const threadGone =
  'This thread no longer exists. Go back to the mailbox and refresh.'

// Files are served as downloads. The sandbox policy and nosniff keep an HTML
// attachment from running inside the app's origin.
const safeHeaders = {
  'cache-control': 'private, no-store',
  'content-security-policy': 'sandbox',
  'x-content-type-options': 'nosniff'
}

// A plain ASCII name for old clients plus the UTF-8 name (RFC 6266 and 5987).
// Quotes, backslashes, control characters and anything outside printable
// ASCII never reach the plain name.
export function contentDisposition(filename: string): string {
  const name = filename === '' ? 'attachment' : filename
  const plain = name.replaceAll(/[^\x20-\x7e]|["\\%;]/g, '_')
  const encoded = encodeURIComponent(name).replaceAll(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  )

  return `attachment; filename="${plain}"; filename*=UTF-8''${encoded}`
}

export const ReadingHandlers = HttpApiBuilder.group(
  Api,
  'reading',
  Effect.fn(function* (handlers) {
    const findSiteIcon = yield* FindSiteIcon
    const identity = yield* Identity
    const problems = yield* DeliveryProblemQueries
    const queries = yield* ReadingQueries
    const store = yield* RawMailStore
    const threads = yield* ThreadRepository
    const transactional = yield* TransactionalQueries

    // The services are taken once, when the routes are built, so a request
    // only needs its own HttpServerRequest.
    const answerFailures = <Value, Failure, Requirements>(
      effect: Effect.Effect<Value, Failure, Requirements>
    ) =>
      answerFailuresOf(effect).pipe(
        Effect.provideService(Identity, identity),
        Effect.provideService(ReadingQueries, queries)
      )

    // The thread's mailbox, checked against the caller. An unknown thread is
    // a 404, a thread in someone else's mailbox a 403.
    const openThread = (id: string) =>
      Effect.gen(function* () {
        const person = yield* requirePerson
        const mailbox = yield* queries.findThreadMailbox(id as ThreadId)

        if (Option.isNone(mailbox)) {
          return yield* Effect.fail(new NotFound({ message: threadGone }))
        }

        yield* requireAccess(person, mailbox.value)

        return id as ThreadId
      })

    const serve = (
      key: string,
      headers: Record<string, string>,
      contentType: string
    ) =>
      Effect.gen(function* () {
        const body = yield* store.get(key)

        if (Option.isNone(body)) {
          return yield* Effect.fail(new NotFound({ message: fileGone }))
        }

        return HttpServerResponse.raw(body.value, {
          contentType,
          headers: { ...safeHeaders, ...headers }
        })
      })

    return handlers.handleAll({
      attachment: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const person = yield* requirePerson
            const attachment = yield* queries.findAttachment(params.id)

            if (Option.isNone(attachment)) {
              return yield* Effect.fail(new NotFound({ message: fileGone }))
            }

            yield* requireAccess(person, attachment.value.mailbox)

            return yield* serve(
              attachment.value.storageKey,
              {
                'content-disposition': contentDisposition(
                  attachment.value.filename
                )
              },
              safeContentType(attachment.value.contentType)
            )
          })
        ),

      // Only for the domains of the person's mailboxes, so nobody can make the
      // app ask any other address. The browser keeps the answer: an icon for a
      // day, and that there is none for an hour.
      domainIcon: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const person = yield* requirePerson
            const mailboxes = yield* queries.mailboxesOf(person.email)
            const domain = params.domain.toLowerCase()

            if (!mailboxes.some(({ address }) => address.endsWith(`@${domain}`))) {
              return yield* Effect.fail(new NotFound({ message: domainNotFound }))
            }

            const icon = yield* Effect.promise(() => findSiteIcon(domain))

            if (icon === null) {
              return HttpServerResponse.raw(
                JSON.stringify({ message: `The website of ${domain} has no icon.` }),
                {
                  contentType: 'application/json',
                  headers: { ...safeHeaders, 'cache-control': 'private, max-age=3600' },
                  status: 404
                }
              )
            }

            return HttpServerResponse.raw(icon.body, {
              contentType: icon.contentType,
              headers: { ...safeHeaders, 'cache-control': 'private, max-age=86400' }
            })
          })
        ),

      listAllThreads: ({ query }) =>
        answerFailures(
          Effect.gen(function* () {
            const person = yield* requirePerson
            const mailboxes = yield* queries.mailboxesOf(person.email)
            const search = query.search?.trim() ?? ''

            return yield* threads.listThreads({
              cursor: query.cursor ?? null,
              filter: 'all',
              mailboxes: mailboxes.map((mailbox) => mailbox.address),
              pageSize: allThreadsPageSize,
              search: search === '' ? null : search
            })
          })
        ),

      listThreads: ({ params, query }) =>
        answerFailures(
          Effect.gen(function* () {
            const person = yield* requirePerson
            const mailbox = yield* requireAccess(person, params.address)
            const search = query.search?.trim() ?? ''

            return yield* threads.listThreads({
              cursor: query.cursor ?? null,
              filter: query.filter ?? 'open',
              mailboxes: [mailbox],
              search: search === '' ? null : search
            })
          })
        ),

      me: () =>
        answerFailures(
          Effect.gen(function* () {
            const person = yield* requirePerson

            return {
              apps: yield* transactional.appsOf(person.email),
              branding: yield* Branding,
              email: person.email,
              mailboxes: yield* queries.mailboxesOf(person.email),
              name: person.name
            }
          })
        ),

      rawMessage: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const person = yield* requirePerson
            const message = yield* queries.findMessage(params.id)

            if (Option.isNone(message)) {
              return yield* Effect.fail(new NotFound({ message: messageGone }))
            }

            yield* requireAccess(person, message.value.mailbox)

            if (message.value.rawKey === null) {
              return yield* Effect.fail(new NotFound({ message: fileGone }))
            }

            return yield* serve(
              message.value.rawKey,
              { 'content-disposition': contentDisposition('message.eml') },
              'message/rfc822'
            )
          })
        ),

      setThreadFlags: ({ params, payload }) =>
        answerFailures(
          Effect.gen(function* () {
            const id = yield* openThread(params.id)

            yield* threads.setFlags(id, {
              ...(payload.isArchived === undefined
                ? {}
                : { isArchived: payload.isArchived }),
              ...(payload.isRead === undefined ? {} : { isRead: payload.isRead })
            })
          })
        ),

      thread: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const id = yield* openThread(params.id)
            const thread = yield* threads.findThread(id)

            if (Option.isNone(thread)) {
              return yield* Effect.fail(new NotFound({ message: threadGone }))
            }

            const deliveryProblems = yield* problems.findByProviderIds(
              providerIdsOf(thread.value.messages)
            )

            return {
              ...thread.value,
              messages: thread.value.messages.map(({ providerMessageId, ...message }) => ({
                ...message,
                deliveryProblems: deliveryProblems.get(providerMessageId ?? '') ?? [],
                notice: failureNotice(message)
              }))
            }
          })
        )
    })
  })
)
