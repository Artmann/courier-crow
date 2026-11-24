import {
  EmailAddress,
  sendLimits,
  stuckAfterMilliseconds
} from '@mailbox/core'
import { Clock, Effect, Option, Schema } from 'effect'
import { HttpApiBuilder } from 'effect/http-api'

import { Api } from '../api'
import { TransactionalQueries } from '../database/transactional-queries'
import type {
  SendingAppRow,
  TransactionalRow
} from '../database/transactional-queries'
import {
  answerFailures as answerFailuresOf,
  Conflict,
  Forbidden,
  NotFound,
  PayloadTooLarge,
  Unprocessable
} from '../http-errors'
import { Identity, unknownClientMessage } from '../identity/identity'
import { requireSendingApp } from '../identity/require-sending-app'
import { MailSender } from '../sending/mail-sender'
import { cleanLine, textBytes, withBrackets } from '../sending/outgoing-message'
import { RawMailStore } from '../storage/raw-mail-store'
import {
  bodyKeys,
  contentHash,
  isStuck,
  readRow,
  stuckReason,
  toMessageResponse,
  toSendResult
} from './transactional-message'
import type { TransactionalContent } from './transactional-message'

const maxIdempotencyKeyLength = 200
const maxTemplateNameLength = 100

const beingSentMessage = 'This message is being sent. Try again in a moment.'
const messageGone = 'This message does not exist. Check the id.'
const missingKeyMessage =
  'Give every message an idempotencyKey, for example the id of the thing it is about. It makes retries safe.'
const possibleDuplicateMessage =
  'This message may already have been sent. Pass allowDuplicate to send it again.'

const decodeEmailAddress = Schema.decodeUnknownOption(EmailAddress)

type Outcome =
  | { _tag: 'Refused'; reason: string }
  | { _tag: 'Sent'; providerMessageId: string }
  | { _tag: 'Uncertain'; reason: string }

interface SendBody {
  allowDuplicate?: boolean | undefined
  from: string
  html: string
  idempotencyKey?: string | undefined
  replyTo?: string | null | undefined
  subject: string
  templateName?: string | undefined
  text: string
  to: string
}

function parseAddress(value: string) {
  const address = decodeEmailAddress(value.trim())

  return Option.isNone(address)
    ? Effect.fail(
        new Unprocessable({
          message: `"${value}" is not a valid email address. Check it and try again.`
        })
      )
    : Effect.succeed(address.value)
}

function tooLarge(bytes: number, part: 'HTML' | 'text') {
  return new PayloadTooLarge({
    message: `The message is too large (${Math.ceil(bytes / 1000)} KB of ${part}). Keep each of HTML and text under ${sendLimits.htmlBytes / 1000} KB.`
  })
}

// The checks on what an app sends, in the order the design lists them. The
// subject and the template name come back clean.
function readContent(app: SendingAppRow, body: SendBody) {
  return Effect.gen(function* () {
    const idempotencyKey = (body.idempotencyKey ?? '').trim()

    if (idempotencyKey === '') {
      return yield* Effect.fail(new Unprocessable({ message: missingKeyMessage }))
    }

    if (idempotencyKey.length > maxIdempotencyKeyLength) {
      return yield* Effect.fail(
        new Unprocessable({
          message: `The idempotencyKey is too long. Keep it to ${maxIdempotencyKeyLength} characters or fewer.`
        })
      )
    }

    const from = decodeEmailAddress(body.from.trim())

    if (Option.isNone(from) || !from.value.endsWith(`@${app.domain}`)) {
      return yield* Effect.fail(
        new Unprocessable({
          message: `${app.name} can only send from ${app.domain} addresses.`
        })
      )
    }

    if (!app.senders.includes(from.value)) {
      const sender = from.value.slice(0, from.value.lastIndexOf('@'))

      return yield* Effect.fail(
        new Unprocessable({
          message: `${app.name} cannot send as ${from.value}. Add "${sender}" to the senders of ${app.name} in mail.config.ts and deploy.`
        })
      )
    }

    const to = yield* parseAddress(body.to)
    const replyTo =
      body.replyTo === undefined || body.replyTo === null || body.replyTo.trim() === ''
        ? null
        : yield* parseAddress(body.replyTo)
    const subject = cleanLine(body.subject)

    if (subject.length > sendLimits.subjectLength) {
      return yield* Effect.fail(
        new Unprocessable({
          message: `The subject is too long. Keep it to ${sendLimits.subjectLength} characters or fewer.`
        })
      )
    }

    if (body.html === '' && body.text === '') {
      return yield* Effect.fail(
        new Unprocessable({
          message: 'The message is empty. Give it HTML, text or both.'
        })
      )
    }

    const htmlBytes = textBytes(body.html)
    const plainBytes = textBytes(body.text)

    if (htmlBytes > sendLimits.htmlBytes) {
      return yield* Effect.fail(tooLarge(htmlBytes, 'HTML'))
    }

    if (plainBytes > sendLimits.textBytes) {
      return yield* Effect.fail(tooLarge(plainBytes, 'text'))
    }

    const templateName = [...cleanLine(body.templateName ?? '')]
      .slice(0, maxTemplateNameLength)
      .join('')

    return {
      from: from.value,
      html: body.html,
      idempotencyKey,
      replyTo,
      subject,
      templateName: templateName === '' ? 'unnamed' : templateName,
      text: body.text,
      to
    } satisfies TransactionalContent
  })
}

export const TransactionalHandlers = HttpApiBuilder.group(
  Api,
  'transactional',
  Effect.fn(function* (handlers) {
    const identity = yield* Identity
    const mailSender = yield* MailSender
    const queries = yield* TransactionalQueries
    const store = yield* RawMailStore

    const answerFailures = <Value, Failure, Requirements>(
      effect: Effect.Effect<Value, Failure, Requirements>
    ) =>
      answerFailuresOf(effect).pipe(Effect.provideService(Identity, identity))

    const now = () => Clock.currentTimeMillis

    const reload = (id: string) =>
      Effect.gen(function* () {
        const found = yield* queries.findById(id)

        if (Option.isNone(found)) {
          return yield* Effect.fail(new NotFound({ message: messageGone }))
        }

        return readRow(found.value, yield* now())
      })

    // The row of a message the caller claimed: stores the bodies, sends,
    // and saves what came of it. From the claim to the save nothing can be
    // interrupted, so the row never stays queued because a client went away.
    // Only the call to the provider can be interrupted, and then the outcome
    // is uncertain. A crash leaves the row queued, which counts as failed and
    // uncertain after 5 minutes.
    const deliver = (
      app: SendingAppRow,
      id: string,
      content: TransactionalContent,
      // When this caller claimed the row. The outcome is written only to
      // that claim.
      queuedAt: string
    ) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const keys = bodyKeys(content.from, id)
          const encoder = new TextEncoder()

          // Nothing is sent before both bodies are kept.
          const isStored = yield* Effect.all([
            store.put(keys.html, encoder.encode(content.html)),
            store.put(keys.text, encoder.encode(content.text))
          ]).pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logError('Could not store the bodies of a message', error).pipe(
                Effect.as(false)
              )
            )
          )

          // A retry after the daily run expired the bodies has just written
          // them again.
          if (isStored) {
            yield* queries.markBodiesStored(id)
          }

          const outcome: Outcome = !isStored
            ? { _tag: 'Refused', reason: 'the message could not be stored' }
            : yield* restore(
                mailSender.send({
                  attachments: [],
                  cc: [],
                  from: { address: content.from, name: '' },
                  ...(content.html === '' ? {} : { html: content.html }),
                  inReplyTo: null,
                  references: [],
                  ...(content.replyTo === null ? {} : { replyTo: content.replyTo }),
                  subject: content.subject,
                  text: content.text,
                  to: [content.to]
                })
              ).pipe(
                Effect.match({
                  onFailure: (failure): Outcome =>
                    failure._tag === 'SendFailed'
                      ? { _tag: 'Refused', reason: failure.reason }
                      : { _tag: 'Uncertain', reason: failure.reason },
                  onSuccess: (sent): Outcome => ({
                    _tag: 'Sent',
                    providerMessageId: sent.providerMessageId
                  })
                }),
                Effect.catchCause(() =>
                  Effect.succeed<Outcome>({
                    _tag: 'Uncertain',
                    reason: 'the request ended before the mail service answered'
                  })
                )
              )

          if (outcome._tag === 'Sent') {
            yield* queries.markSent(
              id,
              withBrackets(outcome.providerMessageId),
              new Date(yield* now()).toISOString(),
              queuedAt
            )
          } else {
            yield* queries.markFailed(
              id,
              outcome.reason,
              outcome._tag === 'Uncertain',
              queuedAt
            )
          }

          return toSendResult(yield* reload(id))
        })
      )

    // The answer for a key the app used before, with the same content.
    const sendAgain = (
      app: SendingAppRow,
      found: TransactionalRow,
      content: TransactionalContent,
      allowDuplicate: boolean
    ) =>
      Effect.gen(function* () {
        let row = found
        const time = yield* now()

        if (isStuck(row, time)) {
          yield* queries.giveUp(
            row.id,
            new Date(time - stuckAfterMilliseconds).toISOString(),
            stuckReason
          )
          row = yield* reload(row.id)
        }

        // What a row is when this caller does not send it.
        const answer = (current: TransactionalRow) =>
          current.state === 'queued'
            ? Effect.fail(new Conflict({ message: beingSentMessage }))
            : current.state === 'failed' &&
                current.isOutcomeUncertain &&
                !allowDuplicate
              ? Effect.fail(new Conflict({ message: possibleDuplicateMessage }))
              : Effect.succeed(toSendResult(current))

        if (row.state !== 'failed') {
          return yield* answer(row)
        }

        if (row.isOutcomeUncertain && !allowDuplicate) {
          return yield* answer(row)
        }

        const queuedAt = new Date(time).toISOString()
        const isClaimed = yield* queries.reclaim(
          row.id,
          row.isOutcomeUncertain,
          queuedAt
        )

        if (!isClaimed) {
          return yield* answer(yield* reload(row.id))
        }

        return yield* deliver(app, row.id, content, queuedAt)
      })

    return handlers.handleAll({
      getMessage: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const { name } = yield* requireSendingApp
            const found = yield* queries.findById(params.id)

            // Another app's message answers as a missing one.
            if (Option.isNone(found) || found.value.appName !== name) {
              return yield* Effect.fail(new NotFound({ message: messageGone }))
            }

            return toMessageResponse(readRow(found.value, yield* now()))
          })
        ),

      sendMessage: ({ payload }) =>
        answerFailures(
          Effect.gen(function* () {
            const { name } = yield* requireSendingApp
            const app = yield* queries.findApp(name)

            if (Option.isNone(app)) {
              return yield* Effect.fail(
                new Forbidden({ message: unknownClientMessage })
              )
            }

            const content = yield* readContent(app.value, payload)
            const hash = yield* contentHash(content)
            const id = crypto.randomUUID()
            const queuedAt = new Date(yield* now()).toISOString()
            const claimed = yield* queries.claim({
              appName: name,
              contentHash: hash,
              from: content.from,
              id,
              idempotencyKey: content.idempotencyKey,
              queuedAt,
              replyTo: content.replyTo,
              subject: content.subject,
              templateName: content.templateName,
              to: content.to
            })

            if (Option.isSome(claimed)) {
              return yield* deliver(app.value, claimed.value, content, queuedAt)
            }

            const found = yield* queries.findByKey(name, content.idempotencyKey)

            if (Option.isNone(found)) {
              return yield* Effect.die(
                new Error('A claimed idempotency key has no row.')
              )
            }

            if (found.value.contentHash !== hash) {
              return yield* Effect.fail(
                new Unprocessable({
                  message: `idempotencyKey "${content.idempotencyKey}" was already used for a different message. Use a new key for a new message.`
                })
              )
            }

            return yield* sendAgain(
              app.value,
              found.value,
              content,
              payload.allowDuplicate === true
            )
          })
        )
    })
  })
)
