import { markFailed, markSent } from '@couriercrow/core'
import type { QueuedMessage, SendRefused } from '@couriercrow/core'
import { Clock, Effect, Option, Result } from 'effect'

import { SendingQueries } from '../database/sending-queries'
import type { OutgoingRow } from '../database/sending-queries'
import { ThreadRepository } from '../database/thread-repository'
import { Conflict, NotFound } from '../http-errors'
import type { SignedInPerson } from '../identity/require-access'
import { RawMailStore } from '../storage/raw-mail-store'
import { MailSender, SendFailed } from './mail-sender'
import type { OutgoingMail } from './mail-sender'
import {
  cleanLine,
  possibleDuplicateMessage,
  toResponse,
  withBrackets
} from './outgoing-message'

const messageGone =
  'This message no longer exists. Go back to the mailbox and refresh.'
// All attachments of one message are read within this, together, so the time
// from the claim to the provider stays well under the 5 minutes after which a
// person may give up on the send.
const readTimeout = '60 seconds'

const attachmentUnreadable = 'an attachment file could not be read'

type Outcome =
  | { _tag: 'Refused'; reason: string }
  | { _tag: 'Sent'; providerMessageId: string }
  | { _tag: 'Uncertain'; reason: string }

// Reads one stored attachment. A file that is missing or cannot be read is a
// refusal: nothing was sent.
function loadBytes(key: string) {
  return Effect.gen(function* () {
    const store = yield* RawMailStore

    return yield* Effect.gen(function* () {
      const body = yield* store.get(key)

      if (Option.isNone(body)) {
        return yield* Effect.fail(
          new SendFailed({ reason: 'an attachment file is missing' })
        )
      }

      return new Uint8Array(
        yield* Effect.tryPromise({
          catch: () => new SendFailed({ reason: attachmentUnreadable }),
          try: () => new Response(body.value).arrayBuffer()
        })
      )
    }).pipe(
      Effect.catchTag('StorageError', () =>
        Effect.fail(new SendFailed({ reason: attachmentUnreadable }))
      )
    )
  })
}

// Reads every attachment of a message, one after another, all within 60
// seconds. Running out of time is a refusal too.
function loadAttachments(files: OutgoingRow['attachments']) {
  return Effect.forEach(files, (file) =>
    Effect.map(loadBytes(file.storageKey), (content) => ({
      content,
      contentType: file.contentType,
      filename: file.filename
    }))
  ).pipe(
    Effect.timeoutOrElse({
      duration: readTimeout,
      orElse: () => Effect.fail(new SendFailed({ reason: attachmentUnreadable }))
    })
  )
}

function reload(id: string) {
  return Effect.gen(function* () {
    const found = yield* (yield* SendingQueries).findOutgoing(id)

    if (Option.isNone(found)) {
      return yield* Effect.fail(new NotFound({ message: messageGone }))
    }

    return toResponse(found.value)
  })
}

// Moves the message from `from` to queued (one conditional UPDATE, so one
// caller wins), sends it and saves what came of it. The loser of the race gets
// the message as it is now.
//
// From the claim to the save nothing can be interrupted, so a client that
// disconnects cannot leave a claimed message unsent in queued. Only the call
// to the provider can be interrupted, and then it counts as an uncertain
// outcome.
//
// A crash (or a failing database) between the provider accepting the mail and
// the save leaves the message queued. That cannot be told apart from "not
// sent", so it is not sent again by itself. The claim stores when it
// happened; after 5 minutes a person can give up on the message, which makes
// it failed and uncertain (see giveUpMessage in sending-handlers.ts).
export function claimAndDeliver(input: {
  from: 'draft' | 'failed'
  id: string
  // False for a retry the person did not confirm. Such a retry is not claimed
  // when the message is uncertain.
  isConfirmed: boolean
  person: SignedInPerson
  // Checks the message as it is after the claim. A refusal is saved as a
  // failed message, so nothing stays queued.
  prepare: (row: OutgoingRow) => Result.Result<QueuedMessage, SendRefused>
}) {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const mailSender = yield* MailSender
      const queries = yield* SendingQueries
      const threads = yield* ThreadRepository

      const queuedAt = new Date(yield* Clock.currentTimeMillis).toISOString()

      if (
        !(yield* queries.moveToQueued(
          input.id,
          input.from,
          input.isConfirmed,
          queuedAt
        ))
      ) {
        const current = yield* queries.findOutgoing(input.id)

        // Lost because the message became uncertain after the caller read it.
        if (
          !input.isConfirmed &&
          Option.isSome(current) &&
          current.value.state === 'failed' &&
          current.value.isOutcomeUncertain
        ) {
          return yield* Effect.fail(
            new Conflict({ message: possibleDuplicateMessage })
          )
        }

        return yield* reload(input.id)
      }

      // The row read before the claim may be older than the claim: what is
      // sent is what is stored now.
      const found = yield* queries.findOutgoing(input.id)

      if (Option.isNone(found)) {
        return yield* Effect.fail(new NotFound({ message: messageGone }))
      }

      const row = found.value
      const prepared = input.prepare(row)
      const name = cleanLine(input.person.name)
      const from = {
        address: row.from.address,
        name: name === '' ? row.from.address : name
      }

      const outcome: Outcome = Result.isFailure(prepared)
        ? { _tag: 'Refused', reason: prepared.failure.message }
        : yield* restore(
            Effect.gen(function* () {
              const attachments = yield* loadAttachments(row.attachments)
              const mail: OutgoingMail = {
                attachments,
                cc: row.cc,
                from,
                inReplyTo: row.inReplyTo,
                references: row.references,
                subject: cleanLine(row.subject),
                text: row.text,
                to: row.to
              }

              return yield* mailSender.send(mail)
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
            // Interrupted or crashed while waiting for the provider.
            Effect.catchCause(() =>
              Effect.succeed<Outcome>({
                _tag: 'Uncertain',
                reason: 'the request ended before the mail service answered'
              })
            )
          )

      const now = new Date(yield* Clock.currentTimeMillis)
      const queued: QueuedMessage = Result.isSuccess(prepared)
        ? { ...prepared.success, from }
        : {
            cc: row.cc,
            from,
            id: row.id,
            mailbox: row.mailbox,
            state: 'queued',
            subject: row.subject,
            text: row.text,
            threadId: row.threadId,
            to: row.to
          }
      const message =
        outcome._tag === 'Sent'
          ? markSent(queued, withBrackets(outcome.providerMessageId), now)
          : markFailed(queued, outcome.reason)
      const providerId =
        message.state === 'sent' ? message.providerMessageId : null

      const details = {
        attachments: row.attachments,
        authentication: null,
        // The outcome is saved only while the row is still this claim's: a
        // give-up and a retry while this attempt stalled own it now.
        claimedAt: queuedAt,
        createdBy: input.person.email,
        inReplyTo: row.inReplyTo,
        // Only a send that worked clears the flag: when a confirmed retry of
        // an uncertain message is refused, the first attempt may still have
        // gone out.
        isOutcomeUncertain:
          outcome._tag === 'Uncertain' ||
          (outcome._tag !== 'Sent' && row.isOutcomeUncertain),
        rawKey: null,
        references: row.references
      }

      const result = yield* threads.saveMessage(message, {
        ...details,
        rfcMessageId: providerId ?? row.rfcMessageId
      })

      // This attempt lost its claim while it waited. The row is left as the
      // later attempt saved it.
      if (result === 'stale') {
        yield* Effect.logWarning(
          'A send finished after its claim was given up. Its outcome was not saved.',
          { id: row.id, outcome: outcome._tag }
        )

        return yield* reload(row.id)
      }

      if (result === 'duplicate' && providerId !== null) {
        // Another message in this mailbox already has the provider's id. It
        // can happen when the mail was addressed to a mailbox of ours and that
        // copy arrived before this save. The mail is sent, so the row is saved
        // as sent too: without a Message-ID (a missing one is never a
        // duplicate), and with the provider's id in provider_message_id.
        yield* Effect.logWarning(
          'The id the provider gave is already stored. The message is saved as sent without a Message-ID.',
          { id: row.id, providerId }
        )
        // The second save may fail or collide too. The answer below is the
        // stored row, so it never claims more than what is stored.
        yield* threads
          .saveMessage(message, { ...details, rfcMessageId: null })
          .pipe(
            Effect.flatMap((second) =>
              second === 'duplicate'
                ? Effect.logWarning(
                    'The message could not be saved without its Message-ID either.',
                    { id: row.id, providerId }
                  )
                : Effect.void
            ),
            Effect.catch((error) =>
              Effect.logWarning(
                'The message could not be saved without its Message-ID.',
                { error, id: row.id, providerId }
              )
            )
          )
      }

      const stored = yield* reload(row.id)

      // A retry that worked: the failed save had made the thread unread. It
      // stays unread when mail that arrived since is waiting in it.
      if (
        stored.state === 'sent' &&
        input.from === 'failed' &&
        !(yield* queries.hasNewerReceivedMessage(row.id))
      ) {
        yield* threads.setFlags(row.threadId, { isRead: true })
      }

      return stored
    })
  )
}
