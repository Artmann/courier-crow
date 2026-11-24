import {
  displaySubject,
  EmailAddress,
  encodedSizeInBytes,
  queueDraft,
  replySubject,
  retryFailed,
  sendLimits,
  sentSizeInBytes,
  stripControlCharacters,
  stuckAfterMilliseconds,
  tooLargeMessage
} from '@mailbox/core'
import type { Draft, MessageId, ThreadId } from '@mailbox/core'
import { Clock, Effect, Option, Result, Schema, Stream } from 'effect'
import { HttpServerRequest } from 'effect/http'
import { HttpApiBuilder } from 'effect/http-api'

import { Api } from '../api'
import { DirectoryRepository } from '../database/directory-repository'
import { ReadingQueries } from '../database/reading-queries'
import { SendingQueries } from '../database/sending-queries'
import type { OutgoingRow } from '../database/sending-queries'
import { ThreadRepository } from '../database/thread-repository'
import {
  answerFailures as answerFailuresOf,
  Conflict,
  NotFound,
  PayloadTooLarge,
  Unprocessable
} from '../http-errors'
import { safeContentType } from '../http/content-type'
import { Identity } from '../identity/identity'
import { requireAccess, requirePerson } from '../identity/require-access'
import { RawMailStore } from '../storage/raw-mail-store'
import { claimAndDeliver } from './deliver-mail'
import { MailSender } from './mail-sender'
import {
  cleanLine,
  contentOf,
  possibleDuplicateMessage,
  textBytes,
  toResponse
} from './outgoing-message'

const maxFilenameLength = 255

const attachmentMissing =
  'One of the attachments could not be found. Upload it again.'
const draftGone = 'This draft no longer exists.'
const messageGone =
  'This message no longer exists. Go back to the mailbox and refresh.'

const decodeEmailAddress = Schema.decodeUnknownOption(EmailAddress)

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

// The size is the size as sent, with the attachments base64-encoded.
function limitsOf(row: OutgoingRow) {
  return {
    attachmentCount: row.attachments.length,
    sizeInBytes: sentSizeInBytes(
      textBytes(row.text),
      row.attachments.map((file) => file.sizeInBytes)
    )
  }
}

// The messages for a retry of something that cannot be retried.
function notRetryable(row: OutgoingRow): Conflict | null {
  switch (row.state) {
    case 'draft':
      return new Conflict({
        message: 'This message has not been sent yet. Use Send.'
      })

    case 'queued':
      return new Conflict({
        message: 'This message is being sent. Refresh in a moment.'
      })

    case 'received':
      return new Conflict({ message: 'Only messages you sent can be retried.' })

    case 'sent':
      return new Conflict({ message: 'This message was already sent.' })

    default:
      return null
  }
}

export const SendingHandlers = HttpApiBuilder.group(
  Api,
  'sending',
  Effect.fn(function* (handlers) {
    const directory = yield* DirectoryRepository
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
        Effect.provideService(MailSender, mailSender),
        Effect.provideService(RawMailStore, store),
        Effect.provideService(ReadingQueries, reading),
        Effect.provideService(SendingQueries, queries),
        Effect.provideService(ThreadRepository, threads)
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

    // Nothing is written from an archived mailbox.
    const requireActive = (mailbox: EmailAddress) =>
      Effect.gen(function* () {
        if (Option.isNone(yield* directory.findActiveMailbox(mailbox))) {
          return yield* Effect.fail(
            new Unprocessable({
              message: `${mailbox} is archived. Add it back to mail.config.ts and deploy before sending from it.`
            })
          )
        }
      })

    const reload = (id: string) =>
      Effect.gen(function* () {
        const found = yield* queries.findOutgoing(id)

        if (Option.isNone(found)) {
          return yield* Effect.fail(new NotFound({ message: messageGone }))
        }

        return toResponse(found.value)
      })

    // The checks that apply to a draft whenever it is written. The subject
    // comes back clean, and empty when nothing is left of it.
    const readContent = (body: {
      attachmentIds: readonly string[]
      cc: readonly string[]
      subject: string
      text: string
      to: readonly string[]
    }) =>
      Effect.gen(function* () {
        const to = unique(yield* parseRecipients(body.to))
        const cc = unique(yield* parseRecipients(body.cc)).filter(
          (address) => !to.includes(address)
        )
        const count = to.length + cc.length
        const attachmentCount = unique(body.attachmentIds).length

        if (count > sendLimits.recipientCount) {
          return yield* Effect.fail(
            new Unprocessable({
              message: `This message has ${count} recipients. The limit is ${sendLimits.recipientCount}. Remove some recipients or send it in two parts.`
            })
          )
        }

        if (attachmentCount > sendLimits.attachmentCount) {
          return yield* Effect.fail(
            new Unprocessable({
              message: `This message has ${attachmentCount} attachments. The limit is ${sendLimits.attachmentCount}. Remove some attachments or send it in two parts.`
            })
          )
        }

        if (body.subject.length > sendLimits.subjectLength) {
          return yield* Effect.fail(
            new Unprocessable({
              message: `The subject is too long. Keep it to ${sendLimits.subjectLength} characters or fewer.`
            })
          )
        }

        // The store keeps no more of a text than this. A longer one would be
        // cut.
        if (textBytes(body.text) > sendLimits.textBytes) {
          return yield* Effect.fail(
            new Unprocessable({
              message:
                'The text of this message is longer than 500 KB. Shorten it or send the content as an attachment.'
            })
          )
        }

        return { cc, subject: cleanLine(body.subject), to }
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

    // Uploads a draft let go of are deleted from the object store too. A
    // failing delete only leaves a file behind: purging the mailbox removes it.
    const deleteFiles = (keys: readonly string[]) =>
      keys.length === 0
        ? Effect.void
        : store.delete(keys).pipe(
            Effect.catch((error) =>
              Effect.logWarning('Could not delete dropped uploads', error)
            )
          )

    return handlers.handleAll({
      createDraft: ({ params, payload }) =>
        answerFailures(
          Effect.gen(function* () {
            const person = yield* requirePerson
            const mailbox = yield* requireAccess(person, params.address)

            yield* requireActive(mailbox)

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

              // A draft, or a message that never went out, is not something
              // the other side has seen.
              if (
                found.value.state !== 'received' &&
                found.value.state !== 'sent'
              ) {
                return yield* Effect.fail(
                  new Unprocessable({
                    message:
                      'You can only reply to a message that was received or sent.'
                  })
                )
              }

              original = found.value
            }

            // A reply to received mail goes to its first Reply-To address,
            // or to its sender when it has none.
            const defaultTo =
              original === null
                ? []
                : original.state === 'received'
                  ? [original.replyTo[0] ?? original.from.address]
                  : original.to
            const to = content.to.length === 0 ? defaultTo : content.to
            const subject =
              content.subject === ''
                ? original === null
                  ? displaySubject(null)
                  : replySubject(original.subject)
                : content.subject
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

      // The message row goes first, while it is a draft: that is the commit
      // point, so a send that claims the draft afterwards finds nothing, and a
      // send that claimed it first makes this a 409 that deletes nothing. Then
      // the attachment rows, their files and an empty thread. A failure after
      // the message row leaves rows and files that no message points to and
      // no reader shows.
      discardDraft: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const { row } = yield* openMessage(params.id, draftGone)

            if (row.state === 'received') {
              return yield* Effect.fail(new NotFound({ message: draftGone }))
            }

            const alreadySent = new Conflict({
              message:
                'This message was already sent and can no longer be discarded.'
            })

            if (row.state !== 'draft') {
              return yield* Effect.fail(alreadySent)
            }

            yield* requireActive(row.mailbox)

            const deleted = yield* queries.deleteDraft(row.id)

            if (Option.isNone(deleted)) {
              const current = yield* queries.findOutgoing(row.id)

              return yield* Effect.fail(
                Option.isNone(current)
                  ? new NotFound({ message: draftGone })
                  : alreadySent
              )
            }

            yield* deleteFiles(
              yield* queries.deleteAttachmentsOfDeletedMessage(row.id)
            )
            yield* queries.deleteEmptyThread(
              deleted.value.threadId,
              deleted.value.mailbox
            )
          })
        ),

      // The move is one conditional UPDATE on the state and the age of the
      // claim, so a send that finishes meanwhile wins, and a message that
      // only just started cannot be given up.
      giveUpMessage: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const { row } = yield* openMessage(params.id, messageGone)
            const notSending = new Conflict({
              message:
                'This message is not being sent. Refresh to see where it is.'
            })

            if (row.state !== 'queued') {
              return yield* Effect.fail(notSending)
            }

            yield* requireActive(row.mailbox)

            const now = yield* Clock.currentTimeMillis
            const queuedBefore = new Date(now - stuckAfterMilliseconds)
            const isMoved = yield* queries.giveUp(
              row.id,
              queuedBefore.toISOString(),
              'the send did not finish'
            )

            if (!isMoved) {
              const current = yield* reload(row.id)

              return yield* Effect.fail(
                current.state === 'queued'
                  ? new Conflict({
                      message:
                        'This message started sending less than 5 minutes ago. Wait a little, then refresh.'
                    })
                  : notSending
              )
            }

            return yield* reload(row.id)
          })
        ),

      retryMessage: ({ params, payload }) =>
        answerFailures(
          Effect.gen(function* () {
            const { person, row } = yield* openMessage(params.id, messageGone)
            const refused = notRetryable(row)

            if (refused !== null) {
              return yield* Effect.fail(refused)
            }

            yield* requireActive(row.mailbox)

            if (
              row.isOutcomeUncertain &&
              payload?.confirmPossibleDuplicate !== true
            ) {
              return yield* Effect.fail(
                new Conflict({ message: possibleDuplicateMessage })
              )
            }

            return yield* claimAndDeliver({
              from: 'failed',
              id: row.id,
              isConfirmed: payload?.confirmPossibleDuplicate === true,
              person,
              prepare: (current) =>
                Result.succeed(
                  retryFailed({
                    ...contentOf(current),
                    reason: current.failureReason ?? 'the reason is unknown',
                    state: 'failed'
                  })
                )
            })
          })
        ),

      sendDraft: ({ params }) =>
        answerFailures(
          Effect.gen(function* () {
            const { person, row } = yield* openMessage(params.id, draftGone)

            if (row.state === 'received') {
              return yield* Effect.fail(new NotFound({ message: draftGone }))
            }

            // Pressing Send twice: whatever the message is now is the answer.
            if (row.state !== 'draft') {
              return toResponse(row)
            }

            yield* requireActive(row.mailbox)

            const prepare = (current: OutgoingRow) =>
              queueDraft(
                { ...contentOf(current), state: 'draft' },
                limitsOf(current)
              )
            const checked = prepare(row)

            if (Result.isFailure(checked)) {
              return yield* Effect.fail(
                new Unprocessable({ message: checked.failure.message })
              )
            }

            return yield* claimAndDeliver({
              from: 'draft',
              id: row.id,
              isConfirmed: true,
              person,
              prepare
            })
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

            yield* requireActive(row.mailbox)

            const content = yield* readContent(payload)
            const attachmentIds = yield* checkUploads(
              row.mailbox,
              row.id,
              payload.attachmentIds
            )

            // Send claims the draft (draft to queued) and only then reads it
            // again, so it sends what is stored after the claim. Every write
            // below acts only while the message is a draft, so a write is
            // either before the claim, and sent, or after it, and nothing.
            // The text goes first. When Send wins that race, nothing was
            // changed and the answer is a plain 409. When it wins between the
            // text and the attachments, the new text was written before the
            // claim and is sent, with whichever attachments were stored at the
            // claim. The stored sent message is what Send read after its
            // claim, so it always matches what went out, and the answer says
            // that the attachment changes were not part of it.
            const isUpdated = yield* queries.updateDraft(row.id, {
              cc: content.cc,
              subject:
                content.subject === '' ? displaySubject(null) : content.subject,
              text: payload.text,
              to: content.to
            })

            // A discard deletes the row: then the draft is gone, not sent.
            const isGone = queries
              .findOutgoing(row.id)
              .pipe(Effect.map(Option.isNone))

            if (!isUpdated) {
              return yield* Effect.fail(
                (yield* isGone)
                  ? new NotFound({ message: draftGone })
                  : alreadySent
              )
            }

            const attachments = yield* queries.replaceDraftAttachments(
              row.id,
              row.mailbox,
              attachmentIds
            )

            yield* deleteFiles(attachments.deletedKeys)

            if (!attachments.isApplied) {
              return yield* Effect.fail(
                (yield* isGone)
                  ? new NotFound({ message: draftGone })
                  : new Conflict({
                      message:
                        'A send started while you were editing. The text you saved is part of it, but your attachment changes may not be.'
                    })
              )
            }

            return yield* reload(row.id)
          })
        ),

      uploadAttachment: ({ params, query }) =>
        answerFailures(
          Effect.gen(function* () {
            const person = yield* requirePerson
            const mailbox = yield* requireAccess(person, params.address)

            yield* requireActive(mailbox)

            const request = yield* HttpServerRequest.HttpServerRequest

            // A file counts at its size as sent, base64-encoded.
            const isTooLarge = (size: number) =>
              encodedSizeInBytes(size) > sendLimits.sizeInBytes
            const tooLarge = (size: number) =>
              Effect.fail(
                new PayloadTooLarge({
                  message: tooLargeMessage(encodedSizeInBytes(size))
                })
              )

            const declared = Number(request.headers['content-length'])
            const isDeclared = Number.isFinite(declared)

            if (isDeclared && isTooLarge(declared)) {
              return yield* tooLarge(declared)
            }

            // Stops reading, and so cancels the body, as soon as the file is
            // past the limit. The size in the message is then the bytes read.
            const chunks: Uint8Array[] = []
            let size = 0

            yield* Stream.runForEach(request.stream, (chunk) =>
              Effect.suspend(() => {
                size += chunk.byteLength

                if (isTooLarge(size)) {
                  return tooLarge(size)
                }

                chunks.push(chunk)

                return Effect.void
              })
            )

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
              ...stripControlCharacters(query.filename ?? '').trim()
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
              storageKey,
              uploadedAt: new Date(yield* Clock.currentTimeMillis).toISOString()
            })

            return { id }
          })
        )
    })
  })
)
