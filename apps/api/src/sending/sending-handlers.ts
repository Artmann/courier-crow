import {
  displaySubject,
  EmailAddress,
  markFailed,
  markSent,
  queueDraft,
  retryFailed
} from '@mailbox/core'
import type {
  Draft,
  FailedMessage,
  MessageContent,
  MessageId,
  QueuedMessage,
  ThreadId
} from '@mailbox/core'
import { Clock, Effect, Option, Result, Schema, Stream } from 'effect'
import { HttpServerRequest } from 'effect/http'
import { HttpApiBuilder } from 'effect/http-api'

import { Api } from '../api'
import { ReadingQueries } from '../database/reading-queries'
import { SendingQueries } from '../database/sending-queries'
import type { DraftContent, OutgoingRow } from '../database/sending-queries'
import { ThreadRepository } from '../database/thread-repository'
import {
  answerFailures as answerFailuresOf,
  Conflict,
  NotFound,
  PayloadTooLarge,
  Unprocessable
} from '../http-errors'
import { Identity } from '../identity/identity'
import { requireAccess, requirePerson } from '../identity/require-access'
import { safeContentType } from '../reading/reading-handlers'
import { RawMailStore } from '../storage/raw-mail-store'
import { dailyLimitReason, MailSender, SendFailed } from './mail-sender'
import type { OutgoingMail } from './mail-sender'

const mebibyte = 1024 * 1024
const maxAttachmentBytes = 25 * mebibyte
const maxFilenameLength = 255
// The most the store keeps of a message text. A longer one would be cut.
const maxTextBytes = 500_000
// The most recipients the store keeps. The limit for sending is lower and is
// checked by queueDraft when the message is sent.
const maxStoredRecipients = 200

const attachmentMissing =
  'One of the attachments could not be found. Upload it again.'
const dailyLimitMessage =
  "Cloudflare's daily sending limit for this account is reached. The message is saved under Failed. Retry tomorrow, or ask Cloudflare to raise the limit."
const draftGone = 'This draft no longer exists.'
const messageGone =
  'This message no longer exists. Go back to the mailbox and refresh.'

const decodeEmailAddress = Schema.decodeUnknownOption(EmailAddress)

// The id with its angle brackets, the way every stored id has them.
function withBrackets(id: string): string {
  const trimmed = id.trim()

  return trimmed.startsWith('<') && trimmed.endsWith('>')
    ? trimmed
    : `<${trimmed}>`
}

function replySubject(subject: string): string {
  return /^\s*re:/i.test(subject) ? subject : `Re: ${subject}`
}

function textBytes(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

// "sam@lee.co", or "sam@lee.co and 2 more".
function recipientLabel(row: OutgoingRow): string {
  const everyone = [...row.to, ...row.cc]
  const others = everyone.length - 1

  return others <= 0
    ? (everyone[0] ?? 'the recipient')
    : `${everyone[0]} and ${others} more`
}

function failureNotice(row: OutgoingRow): string | null {
  if (row.state !== 'failed') {
    return null
  }

  const reason = row.failureReason ?? 'the reason is unknown'

  return reason === dailyLimitReason
    ? dailyLimitMessage
    : `The message to ${recipientLabel(row)} was not sent: ${reason}. It is saved under Failed. Open it and choose Retry.`
}

function toResponse(row: OutgoingRow) {
  return {
    attachments: row.attachments.map((attachment) => ({
      contentType: attachment.contentType,
      filename: attachment.filename,
      id: attachment.id,
      sizeInBytes: attachment.sizeInBytes
    })),
    cc: row.cc,
    createdAt: row.createdAt,
    failureReason: row.failureReason,
    from: row.from,
    id: row.id,
    message: failureNotice(row),
    rfcMessageId: row.rfcMessageId,
    sentAt: row.sentAt,
    state: row.state,
    subject: row.subject,
    text: row.text,
    threadId: row.threadId,
    to: row.to
  }
}

function contentOf(row: OutgoingRow): MessageContent {
  return {
    cc: row.cc,
    from: row.from,
    id: row.id,
    mailbox: row.mailbox,
    subject: row.subject,
    text: row.text,
    threadId: row.threadId,
    to: row.to
  }
}

function unique<Item>(items: readonly Item[]): Item[] {
  return [...new Set(items)]
}

function parseRecipients(
  values: readonly string[]
): Effect.Effect<EmailAddress[], Unprocessable> {
  const addresses: EmailAddress[] = []

  for (const value of values) {
    const address = decodeEmailAddress(value.trim())

    if (Option.isNone(address)) {
      return Effect.fail(
        new Unprocessable({
          message: `"${value}" is not a valid email address. Check it and try again.`
        })
      )
    }

    addresses.push(address.value)
  }

  return Effect.succeed(addresses)
}

// The recipients of a request: valid, without duplicates. An address that is
// in both lists stays in "to".
function readRecipients(body: { cc: readonly string[]; to: readonly string[] }) {
  return Effect.gen(function* () {
    const to = unique(yield* parseRecipients(body.to))
    const cc = unique(yield* parseRecipients(body.cc)).filter(
      (address) => !to.includes(address)
    )

    return { cc, to }
  })
}

export const SendingHandlers = HttpApiBuilder.group(
  Api,
  'sending',
  Effect.fn(function* (handlers) {
    const identity = yield* Identity
    const mailSender = yield* MailSender
    const queries = yield* SendingQueries
    const reading = yield* ReadingQueries
    const store = yield* RawMailStore
    const threads = yield* ThreadRepository

    const answerFailures = <Value, Failure, Requirements>(
      effect: Effect.Effect<Value, Failure, Requirements>
    ) =>
      answerFailuresOf(effect).pipe(
        Effect.provideService(Identity, identity),
        Effect.provideService(ReadingQueries, reading)
      )

    // The message, checked against the caller. A message in a mailbox the
    // caller cannot open is a 403.
    const openMessage = (id: string, gone: string) =>
      Effect.gen(function* () {
        const person = yield* requirePerson
        const found = yield* queries.findOutgoing(id)

        if (Option.isNone(found)) {
          return yield* Effect.fail(new NotFound({ message: gone }))
        }

        yield* requireAccess(person, found.value.mailbox)

        return { person, row: found.value }
      })

    const reload = (id: string) =>
      Effect.gen(function* () {
        const found = yield* queries.findOutgoing(id)

        if (Option.isNone(found)) {
          return yield* Effect.fail(new NotFound({ message: messageGone }))
        }

        return toResponse(found.value)
      })

    // The checks that apply to a draft's text and recipients whenever it is
    // written.
    const readContent = (body: {
      cc: readonly string[]
      subject: string
      text: string
      to: readonly string[]
    }) =>
      Effect.gen(function* () {
        const { cc, to } = yield* readRecipients(body)
        const count = to.length + cc.length

        if (count > maxStoredRecipients) {
          return yield* Effect.fail(
            new Unprocessable({
              message: `This message has ${count} recipients. The limit is 50. Remove some recipients or send it in two parts.`
            })
          )
        }

        if (textBytes(body.text) > maxTextBytes) {
          return yield* Effect.fail(
            new Unprocessable({
              message:
                'The text of this message is longer than 500 KB. Shorten it or send the content as an attachment.'
            })
          )
        }

        return { cc, to }
      })

    // The uploads must all be in this mailbox and free (or already on this
    // draft). Anything else is the same answer, so nothing shows what exists.
    const checkUploads = (
      mailbox: EmailAddress,
      messageId: string,
      ids: readonly string[]
    ) =>
      Effect.gen(function* () {
        const wanted = unique(ids)
        const found = yield* queries.findAvailableUploads(
          mailbox,
          messageId,
          wanted
        )

        if (found.length !== wanted.length) {
          return yield* Effect.fail(
            new Unprocessable({ message: attachmentMissing })
          )
        }

        return wanted
      })

    const loadBytes = (key: string) =>
      Effect.gen(function* () {
        const body = yield* store.get(key)

        if (Option.isNone(body)) {
          return yield* Effect.fail(
            new SendFailed({ reason: 'an attachment file is missing' })
          )
        }

        return new Uint8Array(
          yield* Effect.tryPromise({
            catch: () =>
              new SendFailed({ reason: 'an attachment file could not be read' }),
            try: () => new Response(body.value).arrayBuffer()
          })
        )
      }).pipe(
        Effect.catchTag('StorageError', () =>
          Effect.fail(
            new SendFailed({ reason: 'an attachment file could not be read' })
          )
        )
      )

    // Sends a message that is already queued, and saves what came of it.
    // A crash between the provider accepting the mail and the save below leaves
    // the message queued. That cannot be told apart from "not sent", so it is
    // not sent again by itself. A later task deals with stuck queued messages.
    const deliver = (row: OutgoingRow, queued: QueuedMessage) =>
      Effect.gen(function* () {
        const outcome = yield* Effect.gen(function* () {
          const attachments = yield* Effect.forEach(row.attachments, (file) =>
            Effect.map(loadBytes(file.storageKey), (content) => ({
              content,
              contentType: file.contentType,
              filename: file.filename
            }))
          )
          const mail: OutgoingMail = {
            attachments,
            cc: row.cc,
            from: {
              address: row.from.address,
              name: row.from.name ?? row.from.address
            },
            inReplyTo: row.inReplyTo,
            references: row.references,
            subject: row.subject,
            text: row.text,
            to: row.to
          }

          return yield* mailSender.send(mail)
        }).pipe(
          Effect.match({
            onFailure: (failure) => ({ _tag: 'Failed' as const, failure }),
            onSuccess: (sent) => ({ _tag: 'Sent' as const, sent })
          })
        )
        const now = new Date(yield* Clock.currentTimeMillis)
        const message =
          outcome._tag === 'Sent'
            ? markSent(
                queued,
                withBrackets(outcome.sent.providerMessageId),
                now
              )
            : markFailed(queued, outcome.failure.reason)
        const providerId =
          message.state === 'sent' ? message.providerMessageId : null

        yield* threads.saveMessage(message, {
          attachments: row.attachments,
          authentication: null,
          createdBy: row.createdBy,
          inReplyTo: row.inReplyTo,
          rawKey: null,
          references: row.references,
          rfcMessageId: providerId ?? row.rfcMessageId
        })

        return yield* reload(row.id)
      })

    return handlers.handleAll({
      createDraft: ({ params, payload }) =>
        answerFailures(
          Effect.gen(function* () {
            const person = yield* requirePerson
            const mailbox = yield* requireAccess(person, params.address)
            const content = yield* readContent(payload)
            const id = crypto.randomUUID()
            const attachmentIds = yield* checkUploads(
              mailbox,
              id,
              payload.attachmentIds
            )

            let original: OutgoingRow | null = null

            if (payload.replyToMessageId !== undefined) {
              const found = yield* queries.findOutgoing(payload.replyToMessageId)

              if (Option.isNone(found)) {
                return yield* Effect.fail(new NotFound({ message: messageGone }))
              }

              if (found.value.mailbox !== mailbox) {
                return yield* Effect.fail(
                  new Unprocessable({
                    message:
                      'You can only reply from the mailbox that received the message.'
                  })
                )
              }

              original = found.value
            }

            const defaultTo =
              original === null
                ? []
                : original.state === 'received'
                  ? [original.from.address]
                  : original.to
            const to = content.to.length === 0 ? defaultTo : content.to
            const subject =
              payload.subject.trim() === ''
                ? original === null
                  ? displaySubject(null)
                  : replySubject(original.subject)
                : payload.subject
            const parentId = original?.rfcMessageId ?? null

            const draft: Draft = {
              cc: content.cc.filter((address) => !to.includes(address)),
              from: { address: mailbox, name: person.name },
              id: id as MessageId,
              mailbox,
              state: 'draft',
              subject,
              text: payload.text,
              threadId: original?.threadId ?? (crypto.randomUUID() as ThreadId),
              to
            }

            yield* threads.saveMessage(draft, {
              attachments: [],
              authentication: null,
              createdBy: person.email,
              inReplyTo: parentId,
              rawKey: null,
              references:
                original === null
                  ? []
                  : parentId === null
                    ? original.references
                    : [...original.references, parentId],
              rfcMessageId: null
            })
            yield* queries.replaceDraftAttachments(id, mailbox, attachmentIds)

            return yield* reload(id)
          })
        ),

      retryMessage: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const { row } = yield* openMessage(params.id, messageGone)

            if (row.state !== 'failed') {
              return yield* Effect.fail(
                new Conflict({ message: 'This message was already sent.' })
              )
            }

            const failed: FailedMessage = {
              ...contentOf(row),
              reason: row.failureReason ?? 'the reason is unknown',
              state: 'failed'
            }

            // Only one retry gets to send. The others see the current message.
            if (!(yield* queries.moveToQueued(row.id, 'failed'))) {
              return yield* reload(row.id)
            }

            return yield* deliver(row, retryFailed(failed))
          })
        ),

      sendDraft: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const { row } = yield* openMessage(params.id, draftGone)

            if (row.state === 'received') {
              return yield* Effect.fail(new NotFound({ message: draftGone }))
            }

            // Pressing Send twice: whatever the message is now is the answer.
            if (row.state !== 'draft') {
              return toResponse(row)
            }

            const queued = queueDraft(
              { ...contentOf(row), state: 'draft' },
              {
                attachmentCount: row.attachments.length,
                sizeInBytes:
                  textBytes(row.text) +
                  row.attachments.reduce(
                    (total, file) => total + file.sizeInBytes,
                    0
                  )
              }
            )

            if (Result.isFailure(queued)) {
              return yield* Effect.fail(
                new Unprocessable({ message: queued.failure.message })
              )
            }

            // Only one caller moves the draft to queued and sends it. The
            // loser of the race sees the current message.
            if (!(yield* queries.moveToQueued(row.id, 'draft'))) {
              return yield* reload(row.id)
            }

            return yield* deliver(row, queued.success)
          })
        ),

      updateDraft: ({ params, payload }) =>
        answerFailures(
          Effect.gen(function* () {
            const { row } = yield* openMessage(params.id, draftGone)

            if (row.state === 'received') {
              return yield* Effect.fail(new NotFound({ message: draftGone }))
            }

            const alreadySent = new Conflict({
              message: 'This message was already sent and can no longer be edited.'
            })

            if (row.state !== 'draft') {
              return yield* Effect.fail(alreadySent)
            }

            const content = yield* readContent(payload)
            const attachmentIds = yield* checkUploads(
              row.mailbox,
              row.id,
              payload.attachmentIds
            )
            const draft: DraftContent = {
              ...content,
              subject:
                payload.subject.trim() === ''
                  ? displaySubject(null)
                  : payload.subject,
              text: payload.text
            }

            if (!(yield* queries.updateDraft(row.id, draft))) {
              return yield* Effect.fail(alreadySent)
            }

            yield* queries.replaceDraftAttachments(
              row.id,
              row.mailbox,
              attachmentIds
            )

            return yield* reload(row.id)
          })
        ),

      uploadAttachment: ({ params, query }) =>
        answerFailures(
          Effect.gen(function* () {
            const person = yield* requirePerson
            const mailbox = yield* requireAccess(person, params.address)
            const request = yield* HttpServerRequest.HttpServerRequest

            const tooLarge = (size: number) =>
              Effect.fail(
                new PayloadTooLarge({
                  message: `This message is ${Math.ceil(size / mebibyte)} MiB. The limit is 25 MiB. Remove an attachment or share a link instead.`
                })
              )

            const declared = Number(request.headers['content-length'])

            if (Number.isFinite(declared) && declared > maxAttachmentBytes) {
              return yield* tooLarge(declared)
            }

            // Keeps at most the limit, but counts every byte so the message can
            // say how large the file was.
            const chunks: Uint8Array[] = []
            let size = 0

            yield* Stream.runForEach(request.stream, (chunk) =>
              Effect.sync(() => {
                size += chunk.byteLength

                if (size <= maxAttachmentBytes) {
                  chunks.push(chunk)
                }
              })
            )

            if (size > maxAttachmentBytes) {
              return yield* tooLarge(size)
            }

            if (size === 0) {
              return yield* Effect.fail(
                new Unprocessable({
                  message: 'The file is empty. Choose a file with content.'
                })
              )
            }

            const bytes = new Uint8Array(size)
            let offset = 0

            for (const chunk of chunks) {
              bytes.set(chunk, offset)
              offset += chunk.byteLength
            }

            const filename = [
              ...(query.filename ?? '').replaceAll(/\p{Cc}/gu, '').trim()
            ]
              .slice(0, maxFilenameLength)
              .join('')
            const id = crypto.randomUUID()
            const storageKey = `attachments/${mailbox}/uploads/${id}`

            yield* store.put(storageKey, bytes)
            yield* queries.saveUpload({
              contentType: safeContentType(
                request.headers['content-type'] ?? ''
              ),
              filename: filename === '' ? 'attachment' : filename,
              id,
              mailbox,
              sizeInBytes: size,
              storageKey
            })

            return { id }
          })
        )
    })
  })
)
