import type { EmailAddress, MessageId, ThreadId } from '@couriercrow/core'
import { Context, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import type { SqlError } from 'effect/sql/SqlError'

import { timed } from './database-timeout'
import type { DatabaseTimeout } from './database-timeout'
import { storedAddress, storedAddresses } from './stored-address'

// Lookups and conditional writes the sending endpoints need. Every public
// method fails with DatabaseTimeout after 10 seconds.
//
// An uploaded attachment that is not on a message yet has message_id = ''.
// Readers only look at attachments through a message, so it stays invisible
// until a draft takes it.

const decodeStrings = Schema.decodeUnknownSync(Schema.Array(Schema.String))

type Failure = DatabaseTimeout | SqlError

export interface OutgoingAttachment {
  contentType: string
  filename: string
  id: string
  sizeInBytes: number
  storageKey: string
}

// A message as the sending code needs it: any state, with what it takes to
// send or answer it.
export interface OutgoingRow {
  attachments: readonly OutgoingAttachment[]
  cc: readonly EmailAddress[]
  createdAt: string
  createdBy: EmailAddress | null
  failureReason: string | null
  from: { address: EmailAddress; name: string | null }
  id: MessageId
  inReplyTo: string | null
  isOutcomeUncertain: boolean
  mailbox: EmailAddress
  // When a send last claimed the message. Null for one never sent.
  queuedAt: string | null
  references: readonly string[]
  // The Reply-To addresses of a received message. Empty otherwise.
  replyTo: readonly EmailAddress[]
  rfcMessageId: string | null
  sentAt: string | null
  state: 'draft' | 'failed' | 'queued' | 'received' | 'sent'
  subject: string
  text: string
  threadId: ThreadId
  to: readonly EmailAddress[]
}

export interface DraftContent {
  cc: readonly EmailAddress[]
  subject: string
  text: string
  to: readonly EmailAddress[]
}

interface SendingQueriesShape {
  // Discarding a draft, in this order (see the comment at the top of
  // thread-repository.ts): deleteDraft, deleteAttachmentsOfDeletedMessage,
  // then the files, then deleteEmptyThread.
  //
  // Deletes the party and attachment rows of a message whose row is gone,
  // and gives the storage keys of the attachments. Nothing is deleted while
  // the message row exists.
  deleteAttachmentsOfDeletedMessage: (
    id: string
  ) => Effect.Effect<readonly string[], Failure>
  // Deletes the message row, only while it is a draft. This is the commit
  // point of a discard: a send that claims the draft afterwards finds nothing.
  // None when nothing was deleted.
  deleteDraft: (
    id: string
  ) => Effect.Effect<
    Option.Option<{ mailbox: EmailAddress; threadId: ThreadId }>,
    Failure
  >
  // Deletes the thread when no message is left in it.
  deleteEmptyThread: (
    threadId: ThreadId,
    mailbox: EmailAddress
  ) => Effect.Effect<void, Failure>
  // Gives the uploaded attachments with these ids that the message may use:
  // the ones in this mailbox that are not on another message.
  findAvailableUploads: (
    mailbox: EmailAddress,
    messageId: string,
    ids: readonly string[]
  ) => Effect.Effect<readonly OutgoingAttachment[], Failure>
  findOutgoing: (
    id: string
  ) => Effect.Effect<Option.Option<OutgoingRow>, Failure>
  // True when a message of this thread that was received after this one
  // exists.
  hasNewerReceivedMessage: (id: string) => Effect.Effect<boolean, Failure>
  // One conditional UPDATE: queued to failed and uncertain, only while the
  // message is queued and was claimed at or before queuedBefore. True when it
  // moved.
  giveUp: (
    id: string,
    queuedBefore: string,
    reason: string
  ) => Effect.Effect<boolean, Failure>
  // One conditional UPDATE: draft to queued, or failed to queued, with the
  // time of the claim. True for the caller that made the move, false for
  // everyone who lost the race. Without isConfirmed, a failed message whose
  // outcome is uncertain is not moved, even when it became uncertain after
  // the caller read it.
  moveToQueued: (
    id: string,
    from: 'draft' | 'failed',
    isConfirmed: boolean,
    queuedAt: string
  ) => Effect.Effect<boolean, Failure>
  // Puts exactly these uploads on the draft, taking the new ones and deleting
  // the rows of the others. Both statements act only while the message is
  // still a draft. Gives isApplied false when it is not (a send claimed the
  // message meanwhile), and the storage keys of the rows it did delete, for the
  // caller to remove from the object store either way.
  replaceDraftAttachments: (
    messageId: string,
    mailbox: EmailAddress,
    ids: readonly string[]
  ) => Effect.Effect<
    { deletedKeys: readonly string[]; isApplied: boolean },
    Failure
  >
  saveUpload: (
    upload: OutgoingAttachment & { mailbox: EmailAddress; uploadedAt: string }
  ) => Effect.Effect<void, Failure>
  // One statement: deletes at most `limit` uploads that came in at or before
  // `uploadedBefore` and that no message took, or whose message is gone (a
  // discard that stopped after deleting the draft), and gives their storage
  // keys for the caller to remove from the object store.
  sweepUploads: (
    uploadedBefore: string,
    limit: number
  ) => Effect.Effect<readonly string[], Failure>
  // False when the message is not a draft any more. Nothing is written then.
  updateDraft: (
    id: string,
    content: DraftContent
  ) => Effect.Effect<boolean, Failure>
}

export class SendingQueries extends Context.Service<
  SendingQueries,
  SendingQueriesShape
>()('SendingQueries') {
  static readonly layer: Layer.Layer<SendingQueries, never, SqlClient> =
    Layer.effect(
      SendingQueries,
      Effect.gen(function* () {
        const sql = yield* SqlClient

        interface AttachmentRow {
          content_type: string
          filename: string
          id: string
          size_in_bytes: number
          storage_key: string
        }

        const toAttachment = (row: AttachmentRow): OutgoingAttachment => ({
          contentType: row.content_type,
          filename: row.filename,
          id: row.id,
          sizeInBytes: row.size_in_bytes,
          storageKey: row.storage_key
        })

        return SendingQueries.of({
          deleteAttachmentsOfDeletedMessage: timed(
            'deleteAttachmentsOfDeletedMessage',
            (id: string) =>
              Effect.gen(function* () {
                yield* sql`
                  DELETE FROM message_parties
                  WHERE message_id = ${id}
                    AND NOT EXISTS (SELECT 1 FROM messages WHERE messages.id = ${id})
                `

                const rows = yield* sql<{ storage_key: string }>`
                  DELETE FROM attachments
                  WHERE message_id = ${id}
                    AND NOT EXISTS (SELECT 1 FROM messages WHERE messages.id = ${id})
                  RETURNING storage_key
                `

                return rows.map((row) => row.storage_key)
              })
          ),

          deleteDraft: timed('deleteDraft', (id: string) =>
            sql<{ mailbox_address: string; thread_id: string }>`
              DELETE FROM messages WHERE id = ${id} AND state = 'draft'
              RETURNING thread_id, mailbox_address
            `.pipe(
              Effect.map((rows) =>
                Option.map(Option.fromNullishOr(rows[0]), (row) => ({
                  mailbox: storedAddress(row.mailbox_address),
                  threadId: row.thread_id as ThreadId
                }))
              )
            )
          ),

          deleteEmptyThread: timed(
            'deleteEmptyThread',
            (threadId: ThreadId, mailbox: EmailAddress) =>
              sql`
                DELETE FROM threads
                WHERE id = ${threadId}
                  AND mailbox_address = ${mailbox}
                  AND NOT EXISTS (
                    SELECT 1 FROM messages WHERE messages.thread_id = threads.id
                  )
              `.pipe(Effect.asVoid)
          ),

          findAvailableUploads: timed(
            'findAvailableUploads',
            (mailbox: EmailAddress, messageId: string, ids: readonly string[]) =>
              ids.length === 0
                ? Effect.succeed([])
                : sql<AttachmentRow>`
                    SELECT id, filename, content_type, size_in_bytes, storage_key
                    FROM attachments
                    WHERE mailbox_address = ${mailbox}
                      AND message_id IN ('', ${messageId})
                      AND ${sql.in('id', ids)}
                    ORDER BY id
                  `.pipe(Effect.map((rows) => rows.map(toAttachment)))
          ),

          findOutgoing: timed('findOutgoing', (id: string) =>
            Effect.gen(function* () {
              const rows = yield* sql<{
                cc_json: string
                created_at: string
                created_by: string | null
                failure_reason: string | null
                from_address: string
                from_name: string | null
                id: string
                in_reply_to: string | null
                mailbox_address: string
                outcome_uncertain: number
                queued_at: string | null
                references_json: string
                reply_to_json: string
                rfc_message_id: string | null
                sent_at: string | null
                state: OutgoingRow['state']
                subject: string
                text: string
                thread_id: string
                to_json: string
              }>`
                SELECT id, thread_id, mailbox_address, state, rfc_message_id,
                  in_reply_to, references_json, from_address, from_name, to_json,
                  cc_json, reply_to_json, subject, text, failure_reason,
                  outcome_uncertain, queued_at, created_by, created_at, sent_at
                FROM messages WHERE id = ${id}
              `
              const row = rows[0]

              if (row === undefined) {
                return Option.none()
              }

              const attachments = yield* sql<AttachmentRow>`
                SELECT id, filename, content_type, size_in_bytes, storage_key
                FROM attachments WHERE message_id = ${id} ORDER BY id
              `

              return Option.some({
                attachments: attachments.map(toAttachment),
                cc: storedAddresses(row.cc_json),
                createdAt: row.created_at,
                createdBy:
                  row.created_by === null
                    ? null
                    : storedAddress(row.created_by),
                failureReason: row.failure_reason,
                from: {
                  address: storedAddress(row.from_address),
                  name: row.from_name
                },
                id: row.id as MessageId,
                inReplyTo: row.in_reply_to,
                isOutcomeUncertain: row.outcome_uncertain === 1,
                mailbox: storedAddress(row.mailbox_address),
                queuedAt: row.queued_at,
                references: decodeStrings(JSON.parse(row.references_json)),
                replyTo: storedAddresses(row.reply_to_json),
                rfcMessageId: row.rfc_message_id,
                sentAt: row.sent_at,
                state: row.state,
                subject: row.subject,
                text: row.text,
                threadId: row.thread_id as ThreadId,
                to: storedAddresses(row.to_json)
              } satisfies OutgoingRow)
            })
          ),

          giveUp: timed(
            'giveUp',
            (id: string, queuedBefore: string, reason: string) =>
              sql<{ id: string }>`
                UPDATE messages
                SET state = 'failed', outcome_uncertain = 1,
                  failure_reason = ${reason}
                WHERE id = ${id} AND state = 'queued'
                  AND queued_at IS NOT NULL AND queued_at <= ${queuedBefore}
                RETURNING id
              `.pipe(Effect.map((rows) => rows.length > 0))
          ),

          moveToQueued: timed(
            'moveToQueued',
            (
              id: string,
              from: 'draft' | 'failed',
              isConfirmed: boolean,
              queuedAt: string
            ) =>
              sql<{ id: string }>`
                UPDATE messages SET state = 'queued', queued_at = ${queuedAt}
                WHERE id = ${id} AND state = ${from}
                  AND (${isConfirmed ? 1 : 0} = 1 OR outcome_uncertain = 0)
                RETURNING id
              `.pipe(Effect.map((rows) => rows.length > 0))
          ),

          hasNewerReceivedMessage: timed(
            'hasNewerReceivedMessage',
            (id: string) =>
              sql<{ found: number }>`
                SELECT 1 AS found FROM messages
                WHERE state = 'received'
                  AND thread_id = (SELECT thread_id FROM messages WHERE id = ${id})
                  AND mailbox_address = (SELECT mailbox_address FROM messages WHERE id = ${id})
                  AND sequence > (SELECT sequence FROM messages WHERE id = ${id})
                LIMIT 1
              `.pipe(Effect.map((rows) => rows.length > 0))
          ),

          replaceDraftAttachments: timed(
            'replaceDraftAttachments',
            (messageId: string, mailbox: EmailAddress, ids: readonly string[]) =>
              Effect.gen(function* () {
                const isDraft = sql`EXISTS (
                  SELECT 1 FROM messages
                  WHERE messages.id = ${messageId} AND messages.state = 'draft'
                )`
                const isLeftOut =
                  ids.length === 0
                    ? sql`1 = 1`
                    : sql`id NOT IN ${sql.in(ids)}`

                if (ids.length > 0) {
                  yield* sql`
                    UPDATE attachments SET message_id = ${messageId}
                    WHERE mailbox_address = ${mailbox}
                      AND message_id IN ('', ${messageId})
                      AND ${sql.in('id', ids)}
                      AND ${isDraft}
                  `
                }

                // The rows this statement deleted are the files to remove, even
                // when a send claims the message right after it.
                const deleted = yield* sql<{ storage_key: string }>`
                  DELETE FROM attachments
                  WHERE message_id = ${messageId} AND ${isLeftOut} AND ${isDraft}
                  RETURNING storage_key
                `

                const drafts = yield* sql<{ id: string }>`
                  SELECT id FROM messages WHERE id = ${messageId} AND state = 'draft'
                `

                return {
                  deletedKeys: deleted.map((row) => row.storage_key),
                  isApplied: drafts.length > 0
                }
              })
          ),

          saveUpload: timed(
            'saveUpload',
            (
              upload: OutgoingAttachment & {
                mailbox: EmailAddress
                uploadedAt: string
              }
            ) =>
              sql`
                INSERT INTO attachments (
                  id, message_id, mailbox_address, filename, content_type,
                  size_in_bytes, storage_key, uploaded_at
                ) VALUES (
                  ${upload.id}, '', ${upload.mailbox}, ${upload.filename},
                  ${upload.contentType}, ${upload.sizeInBytes}, ${upload.storageKey},
                  ${upload.uploadedAt}
                )
              `.pipe(Effect.asVoid)
          ),

          sweepUploads: timed(
            'sweepUploads',
            (uploadedBefore: string, limit: number) =>
              sql<{ storage_key: string }>`
                DELETE FROM attachments WHERE id IN (
                  SELECT id FROM attachments
                  WHERE uploaded_at IS NOT NULL
                    AND uploaded_at <= ${uploadedBefore}
                    AND (
                      message_id = ''
                      OR NOT EXISTS (
                        SELECT 1 FROM messages
                        WHERE messages.id = attachments.message_id
                      )
                    )
                  ORDER BY uploaded_at
                  LIMIT ${limit}
                )
                RETURNING storage_key
              `.pipe(Effect.map((rows) => rows.map((row) => row.storage_key)))
          ),

          updateDraft: timed('updateDraft', (id: string, content: DraftContent) =>
            sql<{ id: string }>`
              UPDATE messages SET
                subject = ${content.subject},
                text = ${content.text},
                to_json = ${JSON.stringify(content.to)},
                cc_json = ${JSON.stringify(content.cc)}
              WHERE id = ${id} AND state = 'draft'
              RETURNING id
            `.pipe(Effect.map((rows) => rows.length > 0))
          )
        })
      })
    )
}
