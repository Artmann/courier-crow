import {
  EmailAddress,
  sendLimits,
  stripControlCharacters
} from '@couriercrow/core'
import type { Message, MessageId, ThreadId } from '@couriercrow/core'
import { Clock, Context, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import type { SqlError } from 'effect/sql/SqlError'

import { timed } from './database-timeout'
import { isOutsideAddress } from './outside-address'
import { storedAddress, storedAddresses } from './stored-address'
import type { DatabaseTimeout } from './database-timeout'
import type {
  AutomaticKind,
  StoredMessage,
  StoredMessageDetails,
  ThreadSummary,
  ThreadWithMessages
} from './types'

// D1 has no transactions, so saveMessage writes in an order where a failure
// at any step shows nothing wrong and a retry completes the save:
//
//   1. Check that the thread, if it exists, belongs to the message's mailbox.
//   2. Look for a duplicate (same mailbox and Message-ID) among message rows.
//      If there is one, finish its save (see "finishing a save" below) and
//      return 'duplicate'.
//   3. Insert the thread if it is missing. It stays invisible: every read
//      requires a message row in the thread.
//   4. Replace the message's attachment rows, then write its party rows (the
//      outside addresses the contacts of a mailbox are worked out from).
//      Party rows are never deleted and then inserted: the new set is
//      written in one statement (an upsert), then the rows of the message
//      that are not in it are deleted, so a failure leaves the old set or
//      the new one, never none. A party row counts (counts = 1) only when
//      the message row exists and is sent or received; a new message's rows
//      do not count yet.
//      The outcome of a send (extra.claimedAt) does not touch attachment
//      rows at all: they are the claimed draft's and cannot change after the
//      claim. It writes its party rows after step 5, once its guarded write
//      worked: its message row exists already, and an attempt that lost its
//      claim must write nothing.
//   5. Write the message row (thread_updated = 0). This is the commit marker.
//      If another message with the same mailbox and Message-ID got there
//      first, nothing is written, the empty rows from steps 3 and 4 are
//      removed, that message's save is finished (see "finishing a save"
//      below) and the result is 'duplicate'.
//   6. Update the thread's last_message_at and flags from the message row;
//      set its party rows' counts and time from it; for received mail that
//      a person wrote (not an automatic reply), turn a 'contacted' status of
//      the sender into 'replied'; then set the
//      message's thread_updated to 1. A message with
//      thread_updated = 0 was committed but its thread was not updated yet
//      (the save died in between); whoever finds it, a retry, a duplicate
//      delivery or the daily repair, finishes it. A message with
//      thread_updated = 1 is never applied again, so a reader's later
//      changes to the flags and the status stay.
//
// Finishing a save: the party rows are written again from the stored message
// row (from, to, cc), then step 6 runs. Those writes take the time and the
// counts from the message row as it is when they run, and act only while its
// thread_updated is 0, so a save of the message that finished meanwhile is
// never overwritten with what was read before it. A duplicate delivery does
// this for the message it duplicates, so the outcome of a send that died
// before its party rows (a send to the mailbox itself, whose copy then
// arrives) never counts the draft's rows. A sent, received or failed
// message that still has thread_updated = 0 an hour after its time is
// finished the same way by the daily scheduled run, at most 105 a day, what
// fits in its share of D1's queries (maintenance/finish-interrupted-saves.ts).
// That repairs a save that died after step 5, the outcome of a send
// included, which nothing retries. A message whose repair fails is logged
// and tried again the next day; it does not stop the ones after it.
//
// Mail rows are deleted in six places only. Purge deletes an archived
// mailbox and all its mail, from the terminal, after a typed confirmation.
// The other five delete what was never committed as mail:
//
//   - The empty thread, attachment and party rows of a save that lost the
//     race in step 5.
//   - Party rows whose message row does not exist a day after their time, at
//     most 500 a day, by the daily scheduled run
//     (maintenance/sweep-orphan-parties.ts): a save that died before step 5
//     and was never tried again.
//   - The uploads a draft lets go of (SendingQueries.replaceDraftAttachments).
//   - Uploads that no draft took for 24 hours, at most 500 a day, by the
//     daily scheduled run (maintenance/sweep-uploads.ts).
//   - A discarded draft (DELETE /api/drafts/:id). First the message row, only
//     while it is a draft: that one statement is the commit point, so a send
//     that claims the draft later finds nothing, and a send that claimed it
//     first leaves the discard nothing to delete. Then the attachment and
//     party rows of the deleted message, then the stored files, then the
//     thread if no message is left in it. A failure after the message row
//     leaves only attachment or party rows, files or an empty thread that
//     nothing points to and no reader shows.
//
// Besides these, a save replaces rows of its own message: the attachment
// rows of an unclaimed save, and the party rows its new set no longer has
// (step 4).
//
// Every public method fails with DatabaseTimeout after 10 seconds.

export type {
  StoredMessage,
  StoredMessageDetails,
  ThreadSummary,
  ThreadWithMessages
} from './types'

export class ThreadInOtherMailbox extends Schema.TaggedError<ThreadInOtherMailbox>()(
  'ThreadInOtherMailbox',
  { mailbox: EmailAddress, threadId: Schema.String }
) {}

export interface ThreadQuery {
  cursor: string | null
  filter: 'all' | 'archived' | 'open' | 'unread'
  mailboxes: readonly EmailAddress[]
  // How many threads a page holds. 50 when left out.
  pageSize?: number
  search: string | null
}

const maxBodyBytes = sendLimits.textBytes
const maxRfcIds = 50
const defaultPageSize = 50

const Authentication = Schema.NullOr(
  Schema.Struct({
    dkim: Schema.NullOr(Schema.String),
    dmarc: Schema.NullOr(Schema.String),
    spf: Schema.NullOr(Schema.String)
  })
)
const decodeAuthentication = Schema.decodeUnknownSync(Authentication)

interface MessageRow {
  authentication_json: string | null
  automatic_kind: AutomaticKind | null
  cc_json: string
  created_at: string
  failure_reason: string | null
  from_address: string
  from_name: string | null
  html: string | null
  id: string
  is_parsed: number
  is_truncated: number
  outcome_uncertain: number
  provider_message_id: string | null
  queued_at: string | null
  reply_to_json: string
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
    automatic: row.automatic_kind,
    cc: storedAddresses(row.cc_json),
    createdAt: row.created_at,
    failureReason: row.failure_reason,
    from: {
      address: storedAddress(row.from_address),
      name: row.from_name
    },
    html: row.html,
    id: row.id as MessageId,
    isOutcomeUncertain: row.outcome_uncertain === 1,
    isParsed: row.is_parsed === 1,
    isTruncated: row.is_truncated === 1,
    providerMessageId: row.provider_message_id,
    queuedAt: row.queued_at,
    replyTo: storedAddresses(row.reply_to_json),
    rfcMessageId: row.rfc_message_id,
    sentAt: row.sent_at,
    state: row.state,
    subject: row.subject,
    text: row.text,
    to: storedAddresses(row.to_json)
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

// D1 limits a row to 2 MB and a message can be 25 MiB, so the text and the
// HTML are cut at 500 KB each, measured in UTF-8 bytes. The cut never splits
// a character.
function limitBytes(value: string): { isTruncated: boolean; value: string } {
  // A UTF-16 unit takes at most 3 bytes in UTF-8.
  if (value.length * 3 <= maxBodyBytes) {
    return { isTruncated: false, value }
  }

  const bytes = new TextEncoder().encode(value)

  if (bytes.byteLength <= maxBodyBytes) {
    return { isTruncated: false, value }
  }

  let end = maxBodyBytes

  // Bytes of the form 10xxxxxx continue a character that started earlier.
  while (end > 0 && ((bytes[end] ?? 0) & 0b1100_0000) === 0b1000_0000) {
    end -= 1
  }

  return {
    isTruncated: true,
    value: new TextDecoder().decode(bytes.slice(0, end))
  }
}

// The headers count against D1's 2 MB row limit too. A single header value is
// cut at the RFC 5322 line limit.
const maxHeaderLength = 998
// A filename or a content type of an attachment. The receiving code cuts a
// filename with care for its extension first; this is the last line.
const maxAttachmentNameLength = 255
// One statement each, so a message stays within D1's queries per
// invocation. The receiving code stores no more than this; this is the last
// line.
const maxAttachments = 100
const maxRecipients = 200
const maxReferences = 50
const maxSubjectLength = sendLimits.subjectLength

function limitCharacters(
  value: string,
  limit: number
): { isTruncated: boolean; value: string } {
  if (value.length <= limit) {
    return { isTruncated: false, value }
  }

  // Count characters, not UTF-16 units, so a pair is never split.
  const characters = [...value]

  return characters.length <= limit
    ? { isTruncated: false, value }
    : { isTruncated: true, value: characters.slice(0, limit).join('') }
}

// A sender name, an In-Reply-To or an authentication result longer than a
// header line is cut, so one huge value cannot push the row past D1's limit.
function limitHeader(value: string | null): string | null {
  return value === null ? null : limitCharacters(value, maxHeaderLength).value
}

function limitItems<Item>(
  items: readonly Item[],
  limit: number,
  keep: 'first' | 'last'
): { isTruncated: boolean; value: readonly Item[] } {
  if (items.length <= limit) {
    return { isTruncated: false, value: items }
  }

  return {
    isTruncated: true,
    value: keep === 'first' ? items.slice(0, limit) : items.slice(-limit)
  }
}

interface Party {
  address: EmailAddress
  direction: 'from' | 'to'
  isAutomaticReply: boolean
  name: string | null
}

// What the party rows of a message are worked out from: the message as it is
// saved, or its stored row.
interface PartySource {
  automatic: AutomaticKind | null
  cc: readonly EmailAddress[]
  from: { address: EmailAddress; name: string | null }
  isFallbackSender: boolean
  mailbox: EmailAddress
  state: Message['state']
  to: readonly EmailAddress[]
}

// The addresses a message was received from or sent to, before the
// mailboxes of this deployment are left out (the write does that): the
// sender of received mail, the To and Cc recipients of everything else. A
// sender that stands in for a From that could not be read is none.
function partiesOf(source: PartySource): readonly Party[] {
  if (source.state === 'received') {
    return source.isFallbackSender
      ? []
      : [
          {
            address: source.from.address,
            direction: 'from',
            isAutomaticReply: source.automatic === 'reply',
            name: source.from.name
          }
        ]
  }

  return [...new Set([...source.to, ...source.cc])]
    .filter((address) => address !== source.mailbox)
    .map((address) => ({ address, direction: 'to', isAutomaticReply: false, name: null }))
}

interface InterruptedSaveRow {
  automatic_kind: AutomaticKind | null
  cc_json: string
  from_address: string
  from_name: string | null
  id: string
  is_fallback_sender: number
  mailbox_address: string
  state: Message['state']
  to_json: string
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

// Turns what a person typed into a safe FTS5 query: control characters are
// dropped and every word is quoted, so operators and punctuation in the text
// have no special meaning.
function toSearchQuery(search: string): string | null {
  const words = stripControlCharacters(search, ' ')
    .split(/\s+/)
    .filter((word) => word !== '')
    .map((word) => `"${word.replaceAll('"', '""')}"`)

  return words.length === 0 ? null : words.join(' ')
}

interface ThreadRepositoryShape {
  // The sent, received and failed messages whose save stopped after the
  // message row (thread_updated = 0) and whose time is before `before`, at
  // most `limit`, oldest first.
  findInterruptedSaves: (
    before: string,
    limit: number
  ) => Effect.Effect<readonly MessageId[], DatabaseTimeout | SqlError>
  // Writes the party rows of one such message again from its stored row and
  // finishes its thread update (step 6). Safe to run twice.
  finishInterruptedSave: (
    id: MessageId
  ) => Effect.Effect<void, DatabaseTimeout | SqlError>
  findThread: (
    id: ThreadId
  ) => Effect.Effect<
    Option.Option<ThreadWithMessages>,
    DatabaseTimeout | SqlError
  >
  findThreadByRfcIds: (
    mailbox: EmailAddress,
    rfcIds: readonly string[]
  ) => Effect.Effect<Option.Option<ThreadId>, DatabaseTimeout | SqlError>
  listThreads: (query: ThreadQuery) => Effect.Effect<
    { nextCursor: string | null; threads: readonly ThreadSummary[] },
    DatabaseTimeout | SqlError
  >
  // Fails with ThreadInOtherMailbox, before writing anything, when the thread
  // exists in another mailbox. 'stale': extra.claimedAt was given and the row
  // is no longer queued with that claim, so nothing was written.
  saveMessage: (
    message: Message,
    extra: StoredMessageDetails
  ) => Effect.Effect<
    'duplicate' | 'stale' | 'stored',
    DatabaseTimeout | SqlError | ThreadInOtherMailbox
  >
  setFlags: (
    id: ThreadId,
    flags: { isArchived?: boolean; isRead?: boolean }
  ) => Effect.Effect<void, DatabaseTimeout | SqlError>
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

        // Applies a committed message to its thread, using the message's own
        // row, unless that was done already. Safe to run twice. A draft
        // changes nothing: it does not move the thread to the top or reopen
        // it for everyone. A new message's draft has a thread of its own,
        // created with the draft's time, so the writer finds it. Received
        // mail from an address whose status is 'contacted' makes it
        // 'replied'; any other status a person set stays.
        const finishThreadUpdate = (
          messageId: string
        ): Effect.Effect<void, SqlError> =>
          Effect.gen(function* () {
            const now = new Date(yield* Clock.currentTimeMillis).toISOString()

            yield* sql`
              UPDATE threads SET
                last_message_at = CASE WHEN (
                  SELECT state FROM messages WHERE id = ${messageId}
                ) = 'draft' THEN last_message_at ELSE max(last_message_at, (
                  SELECT coalesce(sent_at, created_at) FROM messages WHERE id = ${messageId}
                )) END,
                is_read = CASE WHEN (
                  SELECT state FROM messages WHERE id = ${messageId}
                ) IN ('received', 'failed') THEN 0 ELSE is_read END,
                is_archived = CASE WHEN (
                  SELECT state FROM messages WHERE id = ${messageId}
                ) IN ('received', 'failed') THEN 0 ELSE is_archived END
              WHERE id = (
                  SELECT thread_id FROM messages
                  WHERE id = ${messageId} AND thread_updated = 0
                )
                AND mailbox_address = (
                  SELECT mailbox_address FROM messages WHERE id = ${messageId}
                )
            `
            // The party rows take the state and the time of the row as it is
            // now: they count once the message is sent or received.
            yield* sql`
              UPDATE message_parties SET
                counts = (
                  SELECT (message_parties.direction = 'from' AND messages.state = 'received')
                    OR (message_parties.direction = 'to' AND messages.state = 'sent')
                  FROM messages WHERE messages.id = ${messageId}
                ),
                sent_or_received_at = (
                  SELECT coalesce(messages.sent_at, messages.created_at)
                  FROM messages WHERE messages.id = ${messageId}
                )
              WHERE message_id = ${messageId}
                AND EXISTS (
                  SELECT 1 FROM messages WHERE id = ${messageId} AND thread_updated = 0
                )
            `
            yield* sql`
              UPDATE contact_notes SET
                status = 'replied', updated_by = NULL, updated_at = ${now}
              WHERE status = 'contacted'
                AND mailbox_address = (
                  SELECT mailbox_address FROM messages
                  WHERE id = ${messageId} AND thread_updated = 0 AND state = 'received'
                    AND automatic_kind IS NOT 'reply'
                )
                AND address = (
                  SELECT from_address FROM messages WHERE id = ${messageId}
                )
            `
            yield* sql`UPDATE messages SET thread_updated = 1 WHERE id = ${messageId}`
          })

        // Step 4's party rows. The new set is one statement whatever the
        // number of recipients (the list is one bound JSON value), so it is
        // written whole or not at all; only then are the rows it no longer
        // has deleted. A row counts only while the stored message row is
        // sent or received; finishThreadUpdate sets it again from the row.
        const writeParties = (
          messageId: string,
          mailbox: string,
          parties: readonly Party[],
          at: string
        ): Effect.Effect<void, SqlError> =>
          Effect.gen(function* () {
            const list = JSON.stringify(parties)

            yield* sql`
              INSERT INTO message_parties (
                message_id, mailbox_address, address, name, direction,
                sent_or_received_at, counts, is_automatic_reply
              )
              SELECT ${messageId}, ${mailbox},
                json_extract(value, '$.address'), json_extract(value, '$.name'),
                json_extract(value, '$.direction'), ${at},
                EXISTS (
                  SELECT 1 FROM messages
                  WHERE messages.id = ${messageId}
                    AND messages.state = CASE json_extract(value, '$.direction')
                      WHEN 'from' THEN 'received' ELSE 'sent' END
                ),
                json_extract(value, '$.isAutomaticReply')
              FROM json_each(${list})
              WHERE ${isOutsideAddress(sql, sql.literal("json_extract(value, '$.address')"))}
              ON CONFLICT (message_id, address) DO UPDATE SET
                name = excluded.name,
                direction = excluded.direction,
                sent_or_received_at = excluded.sent_or_received_at,
                counts = excluded.counts,
                is_automatic_reply = excluded.is_automatic_reply
            `
            yield* sql`
              DELETE FROM message_parties
              WHERE message_id = ${messageId}
                AND address NOT IN (
                  SELECT json_extract(value, '$.address') FROM json_each(${list})
                )
            `
          })

        // The party rows of a committed message, written again from its
        // stored row. The addresses come from a read of the row made just
        // before; the time and whether a row counts are taken from the row
        // inside each statement, and both statements act only while the
        // message's thread_updated is 0. So a save of the message that
        // finished in between (it set thread_updated to 1) is never
        // overwritten with what was read before it.
        const rewriteParties = (
          messageId: string,
          parties: readonly Party[]
        ): Effect.Effect<void, SqlError> =>
          Effect.gen(function* () {
            const list = JSON.stringify(parties)

            yield* sql`
              INSERT INTO message_parties (
                message_id, mailbox_address, address, name, direction,
                sent_or_received_at, counts, is_automatic_reply
              )
              SELECT messages.id, messages.mailbox_address,
                json_extract(value, '$.address'), json_extract(value, '$.name'),
                json_extract(value, '$.direction'),
                coalesce(messages.sent_at, messages.created_at),
                messages.state = CASE json_extract(value, '$.direction')
                  WHEN 'from' THEN 'received' ELSE 'sent' END,
                json_extract(value, '$.isAutomaticReply')
              FROM messages, json_each(${list})
              WHERE messages.id = ${messageId}
                AND messages.thread_updated = 0
                AND ${isOutsideAddress(sql, sql.literal("json_extract(value, '$.address')"))}
              ON CONFLICT (message_id, address) DO UPDATE SET
                name = excluded.name,
                direction = excluded.direction,
                sent_or_received_at = excluded.sent_or_received_at,
                counts = excluded.counts,
                is_automatic_reply = excluded.is_automatic_reply
            `
            yield* sql`
              DELETE FROM message_parties
              WHERE message_id = ${messageId}
                AND address NOT IN (
                  SELECT json_extract(value, '$.address') FROM json_each(${list})
                )
                AND EXISTS (
                  SELECT 1 FROM messages WHERE id = ${messageId} AND thread_updated = 0
                )
            `
          })

        // Finishes a committed save that may have stopped after its message
        // row: writes the party rows again from the stored message row (from,
        // to, cc), then runs step 6. The daily repair and a duplicate
        // delivery both finish a save this way, so a send whose outcome save
        // died before its party rows never keeps the draft's rows. Does
        // nothing once the message's thread_updated is 1. Safe to run twice.
        const finishSave = (messageId: string): Effect.Effect<void, SqlError> =>
          Effect.gen(function* () {
            const rows = yield* sql<InterruptedSaveRow>`
              SELECT id, mailbox_address, state, from_address, from_name, to_json,
                cc_json, is_fallback_sender, automatic_kind
              FROM messages
              WHERE id = ${messageId} AND thread_updated = 0
            `
            const row = rows[0]

            if (row === undefined) {
              return
            }

            const parties = partiesOf({
              automatic: row.automatic_kind,
              cc: storedAddresses(row.cc_json),
              from: { address: storedAddress(row.from_address), name: row.from_name },
              isFallbackSender: row.is_fallback_sender === 1,
              mailbox: storedAddress(row.mailbox_address),
              state: row.state,
              to: storedAddresses(row.to_json)
            })

            yield* rewriteParties(row.id, parties)
            yield* finishThreadUpdate(row.id)
          })

        return ThreadRepository.of({
          findInterruptedSaves: timed(
            'findInterruptedSaves',
            (before: string, limit: number) =>
              sql<{ id: string }>`
                SELECT id FROM messages
                WHERE thread_updated = 0
                  AND state IN ('failed', 'received', 'sent')
                  AND coalesce(sent_at, created_at) < ${before}
                ORDER BY sequence
                LIMIT ${limit}
              `.pipe(Effect.map((rows) => rows.map((row) => row.id as MessageId)))
          ),

          finishInterruptedSave: timed('finishInterruptedSave', (id: MessageId) =>
            finishSave(id)
          ),

          findThread: timed('findThread', (id: ThreadId) =>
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
                  to_json, cc_json, reply_to_json, subject, text, html, is_parsed,
                  is_truncated, automatic_kind, authentication_json, failure_reason,
                  outcome_uncertain, provider_message_id, queued_at, created_at, sent_at
                FROM messages
                WHERE thread_id = ${id} AND mailbox_address = ${thread.mailbox_address}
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
                  AND messages.mailbox_address = ${thread.mailbox_address}
                ORDER BY attachments.id
              `

              return Option.some({
                id,
                isArchived: thread.is_archived === 1,
                isRead: thread.is_read === 1,
                mailbox: storedAddress(thread.mailbox_address),
                messages: messages.map((row) =>
                  toStoredMessage(row, attachments)
                ),
                subject: thread.subject
              })
            })
          ),

          findThreadByRfcIds: timed(
            'findThreadByRfcIds',
            (mailbox: EmailAddress, rfcIds: readonly string[]) =>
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
              })
          ),

          listThreads: timed('listThreads', (query: ThreadQuery) =>
            Effect.gen(function* () {
              const pageSize = query.pageSize ?? defaultPageSize
              const [onlyMailbox] = query.mailboxes
              // One mailbox compares equal, so the index also gives the order.
              // More go in as one JSON value: D1 allows 100 values a query.
              const inMailboxes = (column: string) =>
                query.mailboxes.length === 1 && onlyMailbox !== undefined
                  ? sql`${sql(column)} = ${onlyMailbox}`
                  : sql`${sql(column)} IN (SELECT value FROM json_each(${JSON.stringify(query.mailboxes)}))`
              const conditions = [
                inMailboxes('threads.mailbox_address'),
                sql`EXISTS (
                  SELECT 1 FROM messages
                  WHERE messages.thread_id = threads.id
                    AND messages.mailbox_address = threads.mailbox_address
                )`
              ]

              if (query.filter === 'archived') {
                conditions.push(sql`threads.is_archived = 1`)
              } else if (query.filter !== 'all') {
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
                  WHERE ${inMailboxes('messages.mailbox_address')}
                    AND messages.sequence IN (
                      SELECT rowid FROM messages_search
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
                is_archived: number
                is_read: number
                last_message_at: string
                mailbox_address: string
                subject: string
              }>`
                SELECT id, mailbox_address, subject, last_message_at, is_archived, is_read
                FROM threads
                WHERE ${sql.and(conditions)}
                ORDER BY last_message_at DESC, id ASC
                LIMIT ${pageSize + 1}
              `

              const page = rows.slice(0, pageSize)
              const last = page.at(-1)

              const messages =
                page.length === 0
                  ? []
                  : yield* sql<{
                      from_address: string
                      from_name: string | null
                      has_attachments: number
                      state: StoredMessage['state']
                      thread_id: string
                    }>`
                      SELECT messages.thread_id AS thread_id,
                        messages.from_address AS from_address,
                        messages.from_name AS from_name,
                        messages.state AS state,
                        EXISTS (
                          SELECT 1 FROM attachments
                          WHERE attachments.message_id = messages.id
                        ) AS has_attachments
                      FROM messages
                      JOIN threads ON threads.id = messages.thread_id
                        AND threads.mailbox_address = messages.mailbox_address
                      WHERE messages.thread_id IN (
                        SELECT value FROM json_each(${JSON.stringify(page.map((row) => row.id))})
                      )
                      ORDER BY messages.created_at, messages.id
                    `

              return {
                nextCursor:
                  rows.length > pageSize && last !== undefined
                    ? encodeCursor(last.last_message_at, last.id)
                    : null,
                threads: page.map((row) => {
                  const own = messages.filter((message) => message.thread_id === row.id)
                  const written = own.filter((message) => message.state !== 'draft')
                  // Someone with only a draft has not written in the thread yet.
                  const senders = written.length === 0 ? own : written

                  return {
                    hasAttachments: own.some((message) => message.has_attachments === 1),
                    id: row.id as ThreadId,
                    isArchived: row.is_archived === 1,
                    isRead: row.is_read === 1,
                    lastMessageAt: row.last_message_at,
                    mailbox: storedAddress(row.mailbox_address),
                    messageCount: written.length,
                    participants: [
                      ...new Set(senders.map((message) => message.from_name ?? message.from_address))
                    ],
                    subject: row.subject
                  }
                })
              }
            })
          ),

          saveMessage: timed(
            'saveMessage',
            (message: Message, extra: StoredMessageDetails) =>
              Effect.gen(function* () {
                const owners = yield* sql<{ mailbox_address: string }>`
                  SELECT mailbox_address FROM threads WHERE id = ${message.threadId}
                `
                const owner = owners[0]

                if (owner !== undefined && owner.mailbox_address !== message.mailbox) {
                  return yield* Effect.fail(
                    new ThreadInOtherMailbox({
                      mailbox: message.mailbox,
                      threadId: message.threadId
                    })
                  )
                }

                const claimedAt = extra.claimedAt ?? null

                // The outcome of a send belongs to one claim. A later claim
                // (a give-up and a retry) owns the row now.
                const isStale = (id: string) =>
                  sql<{ id: string }>`
                    SELECT id FROM messages
                    WHERE id = ${id} AND state = 'queued' AND queued_at = ${claimedAt}
                  `.pipe(Effect.map((rows) => rows.length === 0))

                if (claimedAt !== null && (yield* isStale(message.id))) {
                  return 'stale' as const
                }

                if (extra.rfcMessageId !== null) {
                  const duplicates = yield* sql<{ id: string }>`
                    SELECT id FROM messages
                    WHERE mailbox_address = ${message.mailbox}
                      AND rfc_message_id = ${extra.rfcMessageId}
                      AND id <> ${message.id}
                  `
                  const existing = duplicates[0]

                  if (existing !== undefined) {
                    yield* finishSave(existing.id)

                    return 'duplicate' as const
                  }
                }

                const now = new Date(yield* Clock.currentTimeMillis).toISOString()
                const { createdAt, sentAt } = messageTimes(message, now)
                const isReceived = message.state === 'received' ? 1 : 0
                const text = limitBytes(message.text)
                const html = limitBytes(
                  message.state === 'received' ? (message.html ?? '') : ''
                )
                const hasHtml =
                  message.state === 'received' && message.html !== null
                const subject = limitCharacters(message.subject, maxSubjectLength)
                const to = limitItems(message.to, maxRecipients, 'first')
                const cc = limitItems(message.cc, maxRecipients, 'first')
                const references = limitItems(extra.references, maxReferences, 'last')
                const attachments = limitItems(extra.attachments, maxAttachments, 'first')
                const fromName = limitHeader(message.from.name)
                const inReplyTo = limitHeader(extra.inReplyTo)
                const failureReason = limitHeader(
                  message.state === 'failed' ? message.reason : null
                )
                const providerMessageId = limitHeader(
                  message.state === 'sent' ? message.providerMessageId : null
                )
                const authentication =
                  extra.authentication === null
                    ? null
                    : {
                        dkim: limitHeader(extra.authentication.dkim),
                        dmarc: limitHeader(extra.authentication.dmarc),
                        spf: limitHeader(extra.authentication.spf)
                      }
                const isTruncated =
                  text.isTruncated ||
                  html.isTruncated ||
                  subject.isTruncated ||
                  to.isTruncated ||
                  cc.isTruncated ||
                  references.isTruncated ||
                  attachments.isTruncated ||
                  (message.state === 'received' && extra.hasMoreAttachments === true)

                yield* sql`
                  INSERT INTO threads (
                    id, mailbox_address, subject, last_message_at, is_read, is_archived
                  ) VALUES (
                    ${message.threadId}, ${message.mailbox}, ${subject.value},
                    ${sentAt ?? createdAt}, ${isReceived === 1 ? 0 : 1}, 0
                  )
                  ON CONFLICT (id) DO NOTHING
                `

                const isFallbackSender =
                  message.state === 'received' && extra.isFallbackSender === true
                const automatic =
                  message.state === 'received' ? (extra.automatic ?? null) : null
                const writeMessageParties = writeParties(
                  message.id,
                  message.mailbox,
                  partiesOf({
                    automatic,
                    cc: cc.value,
                    from: { address: message.from.address, name: fromName },
                    isFallbackSender,
                    mailbox: message.mailbox,
                    state: message.state,
                    to: to.value
                  }),
                  sentAt ?? createdAt
                )

                // The outcome of a send writes its party rows only once the
                // guarded write of its message row worked, so an attempt
                // that lost its claim writes nothing. The row already exists
                // (it was queued), so the order of step 4 is not needed. It
                // never touches the attachment rows: they are the claimed
                // draft's.
                if (claimedAt === null) {
                  yield* sql`DELETE FROM attachments WHERE message_id = ${message.id}`

                  for (const attachment of attachments.value) {
                    yield* sql`
                      INSERT INTO attachments (
                        id, message_id, mailbox_address, filename, content_type,
                        size_in_bytes, storage_key
                      ) VALUES (
                        ${attachment.id}, ${message.id}, ${message.mailbox},
                        ${limitCharacters(attachment.filename, maxAttachmentNameLength).value},
                        ${limitCharacters(attachment.contentType, maxAttachmentNameLength).value},
                        ${attachment.sizeInBytes}, ${attachment.storageKey}
                      )
                    `
                  }

                  yield* writeMessageParties
                }

                const written = yield* sql<{ id: string }>`
                  INSERT INTO messages (
                    id, thread_id, mailbox_address, state, rfc_message_id, in_reply_to,
                    references_json, from_address, from_name, to_json, cc_json,
                    reply_to_json, subject, text, html, raw_key, is_parsed, is_truncated,
                    automatic_kind, is_fallback_sender, authentication_json,
                    provider_message_id, failure_reason, outcome_uncertain, created_by,
                    created_at, sent_at
                  ) VALUES (
                    ${message.id}, ${message.threadId}, ${message.mailbox}, ${message.state},
                    ${extra.rfcMessageId}, ${inReplyTo},
                    ${JSON.stringify(references.value)}, ${message.from.address},
                    ${fromName}, ${JSON.stringify(to.value)},
                    ${JSON.stringify(cc.value)}, ${JSON.stringify(extra.replyTo ?? [])},
                    ${subject.value}, ${text.value},
                    ${hasHtml ? html.value : null},
                    ${extra.rawKey},
                    ${message.state === 'received' ? (message.isParsed ? 1 : 0) : 1},
                    ${isTruncated ? 1 : 0},
                    ${automatic},
                    ${isFallbackSender ? 1 : 0},
                    ${authentication === null ? null : JSON.stringify(authentication)},
                    ${providerMessageId},
                    ${failureReason},
                    ${message.state === 'failed' && extra.isOutcomeUncertain === true ? 1 : 0},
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
                    reply_to_json = excluded.reply_to_json,
                    subject = excluded.subject,
                    text = excluded.text,
                    html = excluded.html,
                    raw_key = excluded.raw_key,
                    is_parsed = excluded.is_parsed,
                    is_truncated = excluded.is_truncated,
                    automatic_kind = excluded.automatic_kind,
                    is_fallback_sender = excluded.is_fallback_sender,
                    authentication_json = excluded.authentication_json,
                    provider_message_id = excluded.provider_message_id,
                    failure_reason = excluded.failure_reason,
                    outcome_uncertain = excluded.outcome_uncertain,
                    created_by = excluded.created_by,
                    sent_at = excluded.sent_at,
                    thread_updated = 0
                  WHERE ${claimedAt} IS NULL
                    OR (messages.state = 'queued' AND messages.queued_at = ${claimedAt})
                  ON CONFLICT (mailbox_address, rfc_message_id) DO NOTHING
                  RETURNING id
                `

                if (written.length === 0 && claimedAt !== null && (yield* isStale(message.id))) {
                  return 'stale' as const
                }

                if (written.length === 0) {
                  yield* sql`
                    DELETE FROM attachments
                    WHERE message_id = ${message.id}
                      AND NOT EXISTS (SELECT 1 FROM messages WHERE messages.id = ${message.id})
                  `
                  yield* sql`
                    DELETE FROM message_parties
                    WHERE message_id = ${message.id}
                      AND NOT EXISTS (SELECT 1 FROM messages WHERE messages.id = ${message.id})
                  `
                  yield* sql`
                    DELETE FROM threads
                    WHERE id = ${message.threadId}
                      AND NOT EXISTS (SELECT 1 FROM messages WHERE messages.thread_id = threads.id)
                  `

                  const winners = yield* sql<{ id: string }>`
                    SELECT id FROM messages
                    WHERE mailbox_address = ${message.mailbox}
                      AND rfc_message_id = ${extra.rfcMessageId}
                  `

                  for (const winner of winners) {
                    yield* finishSave(winner.id)
                  }

                  return 'duplicate' as const
                }

                if (claimedAt !== null) {
                  yield* writeMessageParties
                }

                yield* finishThreadUpdate(message.id)

                return 'stored' as const
              })
          ),

          setFlags: timed(
            'setFlags',
            (id: ThreadId, flags: { isArchived?: boolean; isRead?: boolean }) =>
              sql`
                UPDATE threads SET
                  is_archived = coalesce(${flags.isArchived === undefined ? null : flags.isArchived ? 1 : 0}, is_archived),
                  is_read = coalesce(${flags.isRead === undefined ? null : flags.isRead ? 1 : 0}, is_read)
                WHERE id = ${id}
              `.pipe(Effect.asVoid)
          )
        })
      })
    )
}
