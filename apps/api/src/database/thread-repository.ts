import { EmailAddress } from '@mailbox/core'
import type { Message, MessageId, ThreadId } from '@mailbox/core'
import { Clock, Context, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import type { SqlError } from 'effect/sql/SqlError'

import type {
  StoredMessage,
  StoredMessageDetails,
  ThreadSummary,
  ThreadWithMessages
} from './types'

// D1 has no transactions. saveMessage writes the thread, then the attachments,
// and the message row last. The message row is the commit marker: the
// duplicate check and every read look at message rows only, so a save that
// fails midway shows nothing and saving the message again completes it.

export type {
  StoredMessage,
  StoredMessageDetails,
  ThreadSummary,
  ThreadWithMessages
} from './types'

export interface ThreadQuery {
  cursor: string | null
  filter: 'archived' | 'open' | 'unread'
  mailbox: EmailAddress
  search: string | null
}

const maxRfcIds = 50
const pageSize = 50

const Authentication = Schema.NullOr(
  Schema.Struct({
    dkim: Schema.NullOr(Schema.String),
    dmarc: Schema.NullOr(Schema.String),
    spf: Schema.NullOr(Schema.String)
  })
)
const decodeAuthentication = Schema.decodeUnknownSync(Authentication)
const decodeEmailAddress = Schema.decodeUnknownSync(EmailAddress)
const decodeEmailAddresses = Schema.decodeUnknownSync(
  Schema.Array(EmailAddress)
)

interface MessageRow {
  authentication_json: string | null
  cc_json: string
  created_at: string
  failure_reason: string | null
  from_address: string
  from_name: string | null
  html: string | null
  id: string
  is_parsed: number
  rfc_message_id: string | null
  sent_at: string | null
  state: StoredMessage['state']
  subject: string
  text: string
  thread_id: string
  to_json: string
}

interface AttachmentRow {
  content_type: string
  filename: string
  id: string
  message_id: string
  size_in_bytes: number
}

function toStoredMessage(
  row: MessageRow,
  attachments: readonly AttachmentRow[]
): StoredMessage {
  return {
    attachments: attachments
      .filter((attachment) => attachment.message_id === row.id)
      .map((attachment) => ({
        contentType: attachment.content_type,
        filename: attachment.filename,
        id: attachment.id,
        sizeInBytes: attachment.size_in_bytes
      })),
    authentication: decodeAuthentication(
      row.authentication_json === null
        ? null
        : JSON.parse(row.authentication_json)
    ),
    cc: decodeEmailAddresses(JSON.parse(row.cc_json)),
    createdAt: row.created_at,
    failureReason: row.failure_reason,
    from: {
      address: decodeEmailAddress(row.from_address),
      name: row.from_name
    },
    html: row.html,
    id: row.id as MessageId,
    isParsed: row.is_parsed === 1,
    rfcMessageId: row.rfc_message_id,
    sentAt: row.sent_at,
    state: row.state,
    subject: row.subject,
    text: row.text,
    to: decodeEmailAddresses(JSON.parse(row.to_json))
  }
}

function messageTimes(
  message: Message,
  now: string
): { createdAt: string; sentAt: string | null } {
  switch (message.state) {
    case 'received':
      return {
        createdAt: message.receivedAt.toISOString(),
        sentAt: null
      }

    case 'sent':
      return { createdAt: now, sentAt: message.sentAt.toISOString() }

    default:
      return { createdAt: now, sentAt: null }
  }
}

function encodeCursor(lastMessageAt: string, id: string): string {
  return btoa(JSON.stringify([lastMessageAt, id]))
}

const decodeCursor = Schema.decodeUnknownOption(
  Schema.Tuple([Schema.String, Schema.String])
)

function readCursor(cursor: string): Option.Option<readonly [string, string]> {
  try {
    return decodeCursor(JSON.parse(atob(cursor)))
  } catch {
    return Option.none()
  }
}

// Turns what a person typed into a safe FTS5 query: every word is quoted, so
// operators and punctuation in the text have no special meaning.
function toSearchQuery(search: string): string | null {
  const words = search
    .split(/\s+/)
    .filter((word) => word !== '')
    .map((word) => `"${word.replaceAll('"', '""')}"`)

  return words.length === 0 ? null : words.join(' ')
}

interface ThreadRepositoryShape {
  findThread: (
    id: ThreadId
  ) => Effect.Effect<Option.Option<ThreadWithMessages>, SqlError>
  findThreadByRfcIds: (
    mailbox: EmailAddress,
    rfcIds: readonly string[]
  ) => Effect.Effect<Option.Option<ThreadId>, SqlError>
  listThreads: (query: ThreadQuery) => Effect.Effect<
    { nextCursor: string | null; threads: readonly ThreadSummary[] },
    SqlError
  >
  // The message row is written last. A failed save shows nothing, and saving
  // the same message again completes it.
  saveMessage: (
    message: Message,
    extra: StoredMessageDetails
  ) => Effect.Effect<'duplicate' | 'stored', SqlError>
  setFlags: (
    id: ThreadId,
    flags: { isArchived?: boolean; isRead?: boolean }
  ) => Effect.Effect<void, SqlError>
}

export class ThreadRepository extends Context.Service<
  ThreadRepository,
  ThreadRepositoryShape
>()('ThreadRepository') {
  static readonly layer: Layer.Layer<ThreadRepository, never, SqlClient> =
    Layer.effect(
      ThreadRepository,
      Effect.gen(function* () {
        const sql = yield* SqlClient

        return ThreadRepository.of({
          findThread: (id) =>
            Effect.gen(function* () {
              const threads = yield* sql<{
                id: string
                is_archived: number
                is_read: number
                mailbox_address: string
                subject: string
              }>`
                SELECT id, mailbox_address, subject, is_read, is_archived
                FROM threads WHERE id = ${id}
              `
              const thread = threads[0]

              if (thread === undefined) {
                return Option.none()
              }

              const messages = yield* sql<MessageRow>`
                SELECT id, thread_id, state, rfc_message_id, from_address, from_name,
                  to_json, cc_json, subject, text, html, is_parsed, authentication_json,
                  failure_reason, created_at, sent_at
                FROM messages WHERE thread_id = ${id}
                ORDER BY created_at, id
              `
              if (messages.length === 0) {
                return Option.none()
              }

              const attachments = yield* sql<AttachmentRow>`
                SELECT attachments.id AS id, attachments.message_id AS message_id,
                  attachments.filename AS filename,
                  attachments.content_type AS content_type,
                  attachments.size_in_bytes AS size_in_bytes
                FROM attachments
                JOIN messages ON messages.id = attachments.message_id
                WHERE messages.thread_id = ${id}
                ORDER BY attachments.id
              `

              return Option.some({
                id,
                isArchived: thread.is_archived === 1,
                isRead: thread.is_read === 1,
                mailbox: decodeEmailAddress(thread.mailbox_address),
                messages: messages.map((row) =>
                  toStoredMessage(row, attachments)
                ),
                subject: thread.subject
              })
            }),

          findThreadByRfcIds: (mailbox, rfcIds) =>
            Effect.gen(function* () {
              // D1 allows 100 bound parameters per statement. A reply points
              // at its parents first, so the first candidates are enough.
              const candidates = rfcIds.slice(0, maxRfcIds)

              if (candidates.length === 0) {
                return Option.none()
              }

              const rows = yield* sql<{
                rfc_message_id: string
                thread_id: string
              }>`
                SELECT rfc_message_id, thread_id FROM messages
                WHERE mailbox_address = ${mailbox}
                  AND ${sql.in('rfc_message_id', candidates)}
              `

              for (const rfcId of candidates) {
                const match = rows.find((row) => row.rfc_message_id === rfcId)

                if (match !== undefined) {
                  return Option.some(match.thread_id as ThreadId)
                }
              }

              return Option.none()
            }),

          listThreads: (query) =>
            Effect.gen(function* () {
              const conditions = [
                sql`threads.mailbox_address = ${query.mailbox}`,
                sql`EXISTS (SELECT 1 FROM messages WHERE messages.thread_id = threads.id)`
              ]

              if (query.filter === 'archived') {
                conditions.push(sql`threads.is_archived = 1`)
              } else {
                conditions.push(sql`threads.is_archived = 0`)
              }

              if (query.filter === 'unread') {
                conditions.push(sql`threads.is_read = 0`)
              }

              const searchQuery =
                query.search === null ? null : toSearchQuery(query.search)

              if (searchQuery !== null) {
                conditions.push(sql`threads.id IN (
                  SELECT messages.thread_id FROM messages
                  WHERE messages.mailbox_address = ${query.mailbox}
                    AND messages.id IN (
                      SELECT message_id FROM messages_search
                      WHERE messages_search MATCH ${searchQuery}
                    )
                )`)
              }

              const cursor =
                query.cursor === null ? Option.none() : readCursor(query.cursor)

              if (Option.isSome(cursor)) {
                const [lastMessageAt, id] = cursor.value

                conditions.push(sql`(
                  threads.last_message_at < ${lastMessageAt}
                  OR (threads.last_message_at = ${lastMessageAt} AND threads.id > ${id})
                )`)
              }

              const rows = yield* sql<{
                id: string
                is_read: number
                last_message_at: string
                subject: string
              }>`
                SELECT id, subject, last_message_at, is_read FROM threads
                WHERE ${sql.and(conditions)}
                ORDER BY last_message_at DESC, id ASC
                LIMIT ${pageSize + 1}
              `

              const page = rows.slice(0, pageSize)
              const last = page.at(-1)

              const senders =
                page.length === 0
                  ? []
                  : yield* sql<{
                      from_address: string
                      from_name: string | null
                      thread_id: string
                    }>`
                      SELECT thread_id, from_address, from_name FROM messages
                      WHERE ${sql.in(
                        'thread_id',
                        page.map((row) => row.id)
                      )}
                      ORDER BY created_at, id
                    `

              return {
                nextCursor:
                  rows.length > pageSize && last !== undefined
                    ? encodeCursor(last.last_message_at, last.id)
                    : null,
                threads: page.map((row) => ({
                  id: row.id as ThreadId,
                  isRead: row.is_read === 1,
                  lastMessageAt: row.last_message_at,
                  participants: [
                    ...new Set(
                      senders
                        .filter((sender) => sender.thread_id === row.id)
                        .map((sender) => sender.from_name ?? sender.from_address)
                    )
                  ],
                  subject: row.subject
                }))
              }
            }),

          saveMessage: (message, extra) =>
            Effect.gen(function* () {
              if (extra.rfcMessageId !== null) {
                const duplicates = yield* sql<{ id: string }>`
                  SELECT id FROM messages
                  WHERE mailbox_address = ${message.mailbox}
                    AND rfc_message_id = ${extra.rfcMessageId}
                    AND id <> ${message.id}
                `

                if (duplicates.length > 0) {
                  return 'duplicate' as const
                }
              }

              const now = new Date(yield* Clock.currentTimeMillis).toISOString()
              const { createdAt, sentAt } = messageTimes(message, now)
              const isReceived = message.state === 'received'

              yield* sql`
                INSERT INTO threads (
                  id, mailbox_address, subject, last_message_at, is_read, is_archived
                ) VALUES (
                  ${message.threadId}, ${message.mailbox}, ${message.subject},
                  ${sentAt ?? createdAt}, ${isReceived ? 0 : 1}, 0
                )
                ON CONFLICT (id) DO UPDATE SET
                  last_message_at = max(threads.last_message_at, excluded.last_message_at),
                  is_read = CASE WHEN ${isReceived ? 1 : 0} = 1 THEN 0 ELSE threads.is_read END,
                  is_archived = CASE WHEN ${isReceived ? 1 : 0} = 1 THEN 0 ELSE threads.is_archived END
              `

              yield* sql`DELETE FROM attachments WHERE message_id = ${message.id}`

              for (const attachment of extra.attachments) {
                yield* sql`
                  INSERT INTO attachments (
                    id, message_id, mailbox_address, filename, content_type,
                    size_in_bytes, storage_key
                  ) VALUES (
                    ${attachment.id}, ${message.id}, ${message.mailbox},
                    ${attachment.filename}, ${attachment.contentType},
                    ${attachment.sizeInBytes}, ${attachment.storageKey}
                  )
                  ON CONFLICT (id) DO UPDATE SET
                    message_id = excluded.message_id,
                    mailbox_address = excluded.mailbox_address,
                    filename = excluded.filename,
                    content_type = excluded.content_type,
                    size_in_bytes = excluded.size_in_bytes,
                    storage_key = excluded.storage_key
                `
              }

              // The message row goes last: it is what makes the save visible.
              yield* sql`
                INSERT INTO messages (
                  id, thread_id, mailbox_address, state, rfc_message_id, in_reply_to,
                  references_json, from_address, from_name, to_json, cc_json, subject,
                  text, html, raw_key, is_parsed, authentication_json,
                  provider_message_id, failure_reason, created_by, created_at, sent_at
                ) VALUES (
                  ${message.id}, ${message.threadId}, ${message.mailbox}, ${message.state},
                  ${extra.rfcMessageId}, ${extra.inReplyTo},
                  ${JSON.stringify(extra.references)}, ${message.from.address},
                  ${message.from.name}, ${JSON.stringify(message.to)},
                  ${JSON.stringify(message.cc)}, ${message.subject}, ${message.text},
                  ${message.state === 'received' ? message.html : null},
                  ${extra.rawKey},
                  ${message.state === 'received' ? (message.isParsed ? 1 : 0) : 1},
                  ${extra.authentication === null ? null : JSON.stringify(extra.authentication)},
                  ${message.state === 'sent' ? message.providerMessageId : null},
                  ${message.state === 'failed' ? message.reason : null},
                  ${extra.createdBy}, ${createdAt}, ${sentAt}
                )
                ON CONFLICT (id) DO UPDATE SET
                  state = excluded.state,
                  rfc_message_id = excluded.rfc_message_id,
                  in_reply_to = excluded.in_reply_to,
                  references_json = excluded.references_json,
                  from_address = excluded.from_address,
                  from_name = excluded.from_name,
                  to_json = excluded.to_json,
                  cc_json = excluded.cc_json,
                  subject = excluded.subject,
                  text = excluded.text,
                  html = excluded.html,
                  raw_key = excluded.raw_key,
                  is_parsed = excluded.is_parsed,
                  authentication_json = excluded.authentication_json,
                  provider_message_id = excluded.provider_message_id,
                  failure_reason = excluded.failure_reason,
                  created_by = excluded.created_by,
                  sent_at = excluded.sent_at
              `

              return 'stored' as const
            }),

          setFlags: (id, flags) =>
            sql`
              UPDATE threads SET
                is_archived = coalesce(${flags.isArchived === undefined ? null : flags.isArchived ? 1 : 0}, is_archived),
                is_read = coalesce(${flags.isRead === undefined ? null : flags.isRead ? 1 : 0}, is_read)
              WHERE id = ${id}
            `.pipe(Effect.asVoid)
        })
      })
    )
}
