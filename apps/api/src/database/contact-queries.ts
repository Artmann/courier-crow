import type { ContactStatus, EmailAddress, ThreadId } from '@couriercrow/core'
import { Clock, Context, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import type { SqlError } from 'effect/sql/SqlError'
import type { Fragment } from 'effect/sql/Statement'

import { timed } from './database-timeout'
import { isOutsideAddress } from './outside-address'
import { storedAddress } from './stored-address'
import type { DatabaseTimeout } from './database-timeout'

// The contacts of a mailbox: every outside address it has sent mail to or
// received mail from, worked out from message_parties (see the comment at the
// top of thread-repository.ts for how those rows are written). A party row
// counts only when its message exists and is sent ('to') or received
// ('from'): counts = 1. The list, the export and today's count read only
// party rows and contact_notes, never messages. The status and the note are
// in contact_notes. Every public method fails with DatabaseTimeout after 10
// seconds.

type Failure = DatabaseTimeout | SqlError

export interface ContactSummary {
  address: EmailAddress
  // When the first sent or received mail with this address was sent or
  // received.
  firstContactAt: string
  lastMessageAt: string
  lastReceivedAt: string | null
  lastSentAt: string | null
  // The latest display name their mail gave. Null when it gave none.
  name: string | null
  note: string
  // When the note was last written; null while it never was. A note is
  // saved only over this version.
  noteUpdatedAt: string | null
  receivedCount: number
  sentCount: number
  status: ContactStatus
  wroteFirst: 'contact' | 'mailbox'
}

// A note always comes with the noteUpdatedAt its writer saw.
export type ContactChange =
  | { note: string; noteUpdatedAt: string | null; status?: ContactStatus }
  | { note?: undefined; status: ContactStatus }

export interface ContactThread {
  id: ThreadId
  isRead: boolean
  lastMessageAt: string
  subject: string
}

// waiting: the last mail was ours and was sent before lastSentBefore.
// replied: the mailbox wrote first and they have written since. An
// automatic reply from them (an out-of-office reply) is not them writing:
// it neither counts for replied nor ends waiting.
export type ContactFilter =
  | { _tag: 'all' }
  | { _tag: 'replied' }
  | { _tag: 'status'; status: ContactStatus }
  | { _tag: 'waiting'; lastSentBefore: string }

export interface ContactQuery {
  // Only mail sent or received at or before this time counts. The export
  // sets it to its start, so mail that comes in while it runs does not move
  // a contact between its pages. Missing: all mail.
  asOf?: string
  cursor: string | null
  filter: ContactFilter
  mailbox: EmailAddress
  search: string | null
}

interface ContactRow {
  address: string
  first_contact_at: string
  first_direction: 'from' | 'to'
  last_message_at: string
  last_received_at: string | null
  last_sent_at: string | null
  name: string | null
  note: string
  note_updated_at: string | null
  received_count: number
  sent_count: number
  status: ContactStatus
}

const pageSize = 50
const threadLimit = 50

function toContact(row: ContactRow): ContactSummary {
  return {
    address: storedAddress(row.address),
    firstContactAt: row.first_contact_at,
    lastMessageAt: row.last_message_at,
    lastReceivedAt: row.last_received_at,
    lastSentAt: row.last_sent_at,
    name: row.name,
    note: row.note,
    noteUpdatedAt: row.note_updated_at,
    receivedCount: row.received_count,
    sentCount: row.sent_count,
    status: row.status,
    wroteFirst: row.first_direction === 'from' ? 'contact' : 'mailbox'
  }
}

function encodeCursor(lastMessageAt: string, address: string): string {
  return btoa(JSON.stringify([lastMessageAt, address]))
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

// What a person typed, for LIKE: the wildcards and the escape character
// itself stand for themselves.
function escapeLike(value: string): string {
  return value.replaceAll(/[\\%_]/g, (character) => `\\${character}`)
}

// The party rows that count, of one mailbox, ranked per address: the first
// mail first, and the latest mail with a name first. Ties in time go by
// message id. With asOf, only the rows at or before it.
function rankedParties(
  sql: SqlClient,
  mailbox: EmailAddress,
  address: EmailAddress | null,
  asOf: string | null = null
) {
  return sql`
    SELECT
      address,
      name,
      direction,
      is_automatic_reply,
      sent_or_received_at AS at,
      row_number() OVER (
        PARTITION BY address
        ORDER BY sent_or_received_at, message_id
      ) AS first_rank,
      row_number() OVER (
        PARTITION BY address
        ORDER BY coalesce(name, '') = '', sent_or_received_at DESC, message_id DESC
      ) AS name_rank
    FROM message_parties
    WHERE mailbox_address = ${mailbox}
      AND counts = 1
      AND ${address === null ? sql`1 = 1` : sql`address = ${address}`}
      AND ${asOf === null ? sql`1 = 1` : sql`sent_or_received_at <= ${asOf}`}
      AND ${isOutsideAddress(sql, sql.literal('address'))}
  `
}

function selectContacts(
  sql: SqlClient,
  options: {
    address: EmailAddress | null
    asOf?: string | undefined
    conditions: readonly Fragment[]
    limit: number
    mailbox: EmailAddress
  }
) {
  return sql<ContactRow>`
    WITH ranked AS (${rankedParties(sql, options.mailbox, options.address, options.asOf ?? null)}),
    contacts AS (
      SELECT
        ranked.address AS address,
        min(ranked.at) AS first_contact_at,
        max(ranked.at) AS last_message_at,
        max(CASE WHEN ranked.direction = 'to' THEN ranked.at END) AS last_sent_at,
        max(CASE WHEN ranked.direction = 'from' THEN ranked.at END) AS last_received_at,
        -- Received mail a person wrote: an automatic reply is not the
        -- contact writing back.
        max(
          CASE WHEN ranked.direction = 'from' AND ranked.is_automatic_reply = 0
          THEN ranked.at END
        ) AS last_written_back_at,
        sum(ranked.direction = 'to') AS sent_count,
        sum(ranked.direction = 'from') AS received_count,
        max(CASE WHEN ranked.first_rank = 1 THEN ranked.direction END) AS first_direction,
        max(
          CASE WHEN ranked.name_rank = 1 AND coalesce(ranked.name, '') <> ''
          THEN ranked.name END
        ) AS name
      FROM ranked
      GROUP BY ranked.address
    ),
    summaries AS (
      SELECT contacts.*,
        coalesce(contact_notes.status, 'none') AS status,
        coalesce(contact_notes.note, '') AS note,
        contact_notes.note_updated_at AS note_updated_at
      FROM contacts
      LEFT JOIN contact_notes ON contact_notes.mailbox_address = ${options.mailbox}
        AND contact_notes.address = contacts.address
    )
    SELECT * FROM summaries
    WHERE ${sql.and([sql`1 = 1`, ...options.conditions])}
    ORDER BY last_message_at DESC, address ASC
    LIMIT ${options.limit}
  `
}

function conditionsOf(sql: SqlClient, query: Omit<ContactQuery, 'cursor'>): Fragment[] {
  const conditions: Fragment[] = []

  switch (query.filter._tag) {
    case 'all':
      break

    case 'replied':
      conditions.push(sql`first_direction = 'to' AND last_written_back_at IS NOT NULL`)
      break

    case 'status':
      conditions.push(sql`status = ${query.filter.status}`)
      break

    case 'waiting':
      conditions.push(sql`(
        last_sent_at IS NOT NULL
        AND (last_written_back_at IS NULL OR last_sent_at > last_written_back_at)
        AND last_sent_at < ${query.filter.lastSentBefore}
      )`)
      break
  }

  if (query.search !== null) {
    const pattern = `%${escapeLike(query.search)}%`

    conditions.push(sql`(
      address LIKE ${pattern} ESCAPE '\\'
      OR coalesce(name, '') LIKE ${pattern} ESCAPE '\\'
    )`)
  }

  return conditions
}

// One page of a contact list (and one more row, to know whether there is a
// next page). Exported for the test of its query plan.
export function listContactsStatement(
  sql: SqlClient,
  query: ContactQuery,
  size: number = pageSize
) {
  const conditions = conditionsOf(sql, query)
  const cursor = query.cursor === null ? Option.none() : readCursor(query.cursor)

  if (Option.isSome(cursor)) {
    const [lastMessageAt, address] = cursor.value

    conditions.push(sql`(
      last_message_at < ${lastMessageAt}
      OR (last_message_at = ${lastMessageAt} AND address > ${address})
    )`)
  }

  return selectContacts(sql, {
    address: null,
    asOf: query.asOf,
    conditions,
    limit: size + 1,
    mailbox: query.mailbox
  })
}

interface ContactQueriesShape {
  // Addresses whose first mail with this mailbox is a sent message, sent at
  // or after `since`.
  countNewAddressesSince: (
    mailbox: EmailAddress,
    since: string
  ) => Effect.Effect<number, Failure>
  // How many contacts a query has, counted up to `limit`.
  countContacts: (
    query: Omit<ContactQuery, 'cursor'>,
    limit: number
  ) => Effect.Effect<number, Failure>
  findContact: (
    mailbox: EmailAddress,
    address: EmailAddress
  ) => Effect.Effect<Option.Option<ContactSummary>, Failure>
  // 50 a page unless `size` says otherwise (the export reads 500), the latest
  // mail first.
  listContacts: (query: ContactQuery, size?: number) => Effect.Effect<
    { contacts: readonly ContactSummary[]; nextCursor: string | null },
    Failure
  >
  // Writes the note, the status or both. What is not given stays. 'changed'
  // when the note is no longer the version the writer saw (noteUpdatedAt);
  // nothing is written then.
  saveNote: (
    mailbox: EmailAddress,
    address: EmailAddress,
    change: ContactChange,
    person: EmailAddress
  ) => Effect.Effect<'changed' | 'saved', Failure>
  // Removes the party rows of messages that were never saved, once their
  // time is before `before`: at most `limit` of them. Gives how many.
  removeOrphanParties: (before: string, limit: number) => Effect.Effect<number, Failure>
  // The first 50 threads with sent or received mail with the address, the
  // latest first.
  threadsOf: (
    mailbox: EmailAddress,
    address: EmailAddress
  ) => Effect.Effect<readonly ContactThread[], Failure>
}

export class ContactQueries extends Context.Service<
  ContactQueries,
  ContactQueriesShape
>()('ContactQueries') {
  static readonly layer: Layer.Layer<ContactQueries, never, SqlClient> =
    Layer.effect(
      ContactQueries,
      Effect.gen(function* () {
        const sql = yield* SqlClient

        return ContactQueries.of({
          countNewAddressesSince: timed(
            'countNewAddressesSince',
            (mailbox: EmailAddress, since: string) =>
              sql<{ count: number }>`
                WITH ranked AS (${rankedParties(sql, mailbox, null)})
                SELECT count(*) AS count FROM ranked
                WHERE first_rank = 1 AND direction = 'to' AND at >= ${since}
              `.pipe(Effect.map((rows) => rows[0]?.count ?? 0))
          ),

          countContacts: timed(
            'countContacts',
            (query: Omit<ContactQuery, 'cursor'>, limit: number) =>
              sql<{ count: number }>`
                SELECT count(*) AS count FROM (${selectContacts(sql, {
                  address: null,
                  asOf: query.asOf,
                  conditions: conditionsOf(sql, query),
                  limit,
                  mailbox: query.mailbox
                })})
              `.pipe(Effect.map((rows) => rows[0]?.count ?? 0))
          ),

          findContact: timed(
            'findContact',
            (mailbox: EmailAddress, address: EmailAddress) =>
              selectContacts(sql, { address, conditions: [], limit: 1, mailbox }).pipe(
                Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), toContact))
              )
          ),

          listContacts: timed('listContacts', (query: ContactQuery, size: number = pageSize) =>
            Effect.gen(function* () {
              const rows = yield* listContactsStatement(sql, query, size)
              const page = rows.slice(0, size)
              const last = page.at(-1)

              return {
                contacts: page.map(toContact),
                nextCursor:
                  rows.length > size && last !== undefined
                    ? encodeCursor(last.last_message_at, last.address)
                    : null
              }
            })
          ),

          saveNote: timed(
            'saveNote',
            (
              mailbox: EmailAddress,
              address: EmailAddress,
              change: ContactChange,
              person: EmailAddress
            ) =>
              Effect.gen(function* () {
                const now = new Date(yield* Clock.currentTimeMillis).toISOString()

                // One statement: written only while the note is still the
                // version the writer saw.
                if (change.note !== undefined) {
                  const written = yield* sql<{ address: string }>`
                    INSERT INTO contact_notes (
                      mailbox_address, address, status, note, note_updated_at,
                      updated_by, updated_at
                    ) VALUES (
                      ${mailbox}, ${address}, 'none', ${change.note}, ${now}, ${person}, ${now}
                    )
                    ON CONFLICT (mailbox_address, address) DO UPDATE SET
                      note = excluded.note,
                      note_updated_at = excluded.note_updated_at,
                      updated_by = excluded.updated_by,
                      updated_at = excluded.updated_at
                    WHERE contact_notes.note_updated_at IS ${change.noteUpdatedAt}
                    RETURNING address
                  `

                  if (written.length === 0) {
                    return 'changed' as const
                  }
                }

                if (change.status !== undefined) {
                  yield* sql`
                    INSERT INTO contact_notes (
                      mailbox_address, address, status, note, updated_by, updated_at
                    ) VALUES (
                      ${mailbox}, ${address}, ${change.status}, '', ${person}, ${now}
                    )
                    ON CONFLICT (mailbox_address, address) DO UPDATE SET
                      status = excluded.status,
                      updated_by = excluded.updated_by,
                      updated_at = excluded.updated_at
                  `
                }

                return 'saved' as const
              })
          ),

          removeOrphanParties: timed('removeOrphanParties', (before: string, limit: number) =>
            sql<{ message_id: string }>`
              DELETE FROM message_parties
              WHERE rowid IN (
                SELECT rowid FROM message_parties
                WHERE sent_or_received_at < ${before}
                  AND NOT EXISTS (
                    SELECT 1 FROM messages WHERE messages.id = message_parties.message_id
                  )
                LIMIT ${limit}
              )
              RETURNING message_id
            `.pipe(Effect.map((rows) => rows.length))
          ),

          threadsOf: timed(
            'threadsOf',
            (mailbox: EmailAddress, address: EmailAddress) =>
              sql<{
                id: string
                is_read: number
                last_message_at: string
                subject: string
              }>`
                SELECT id, subject, last_message_at, is_read FROM threads
                WHERE mailbox_address = ${mailbox}
                  AND id IN (
                    SELECT messages.thread_id FROM message_parties
                    JOIN messages ON messages.id = message_parties.message_id
                      AND messages.mailbox_address = message_parties.mailbox_address
                    WHERE message_parties.mailbox_address = ${mailbox}
                      AND message_parties.counts = 1
                      AND message_parties.address = ${address}
                  )
                ORDER BY last_message_at DESC, id ASC
                LIMIT ${threadLimit}
              `.pipe(
                Effect.map((rows) =>
                  rows.map((row) => ({
                    id: row.id as ThreadId,
                    isRead: row.is_read === 1,
                    lastMessageAt: row.last_message_at,
                    subject: row.subject
                  }))
                )
              )
          )
        })
      })
    )
}
