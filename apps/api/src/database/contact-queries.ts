import type { ContactStatus, EmailAddress, ThreadId } from '@mailbox/core'
import { Clock, Context, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import type { SqlError } from 'effect/sql/SqlError'
import type { Fragment } from 'effect/sql/Statement'

import { timed } from './database-timeout'
import { storedAddress } from './stored-address'
import type { DatabaseTimeout } from './database-timeout'

// The contacts of a mailbox: every outside address it has sent mail to or
// received mail from, worked out from message_parties (see the comment at the
// top of thread-repository.ts for how those rows are written). A party row
// counts only when its message exists and is sent ('to') or received
// ('from'). The status and the note are in contact_notes. Every public method
// fails with DatabaseTimeout after 10 seconds.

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
  receivedCount: number
  sentCount: number
  status: ContactStatus
  wroteFirst: 'contact' | 'mailbox'
}

export interface ContactThread {
  id: ThreadId
  isRead: boolean
  lastMessageAt: string
  subject: string
}

// waiting: the last mail was ours and was sent before lastSentBefore.
// replied: the mailbox wrote first and they have written since.
export type ContactFilter =
  | { _tag: 'all' }
  | { _tag: 'replied' }
  | { _tag: 'status'; status: ContactStatus }
  | { _tag: 'waiting'; lastSentBefore: string }

export interface ContactQuery {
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

interface ContactQueriesShape {
  // Addresses whose first mail with this mailbox is a sent message, sent at
  // or after `since`.
  countNewAddressesSince: (
    mailbox: EmailAddress,
    since: string
  ) => Effect.Effect<number, Failure>
  // The contacts of a query without paging, at most `limit` of them.
  exportContacts: (
    query: Omit<ContactQuery, 'cursor'>,
    limit: number
  ) => Effect.Effect<readonly ContactSummary[], Failure>
  findContact: (
    mailbox: EmailAddress,
    address: EmailAddress
  ) => Effect.Effect<Option.Option<ContactSummary>, Failure>
  // 50 a page, the latest mail first.
  listContacts: (query: ContactQuery) => Effect.Effect<
    { contacts: readonly ContactSummary[]; nextCursor: string | null },
    Failure
  >
  // Writes the status, the note or both. What is not given stays.
  saveNote: (
    mailbox: EmailAddress,
    address: EmailAddress,
    change: { note?: string; status?: ContactStatus },
    person: EmailAddress
  ) => Effect.Effect<void, Failure>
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

        // The party rows that count, of one mailbox, ranked per address: the
        // first mail first, and the latest mail with a name first.
        const rankedParties = (mailbox: EmailAddress, address: EmailAddress | null) => sql`
          SELECT
            message_parties.address AS address,
            message_parties.name AS name,
            message_parties.direction AS direction,
            coalesce(messages.sent_at, messages.created_at) AS at,
            row_number() OVER (
              PARTITION BY message_parties.address
              ORDER BY coalesce(messages.sent_at, messages.created_at), messages.sequence
            ) AS first_rank,
            row_number() OVER (
              PARTITION BY message_parties.address
              ORDER BY coalesce(message_parties.name, '') = '',
                coalesce(messages.sent_at, messages.created_at) DESC,
                messages.sequence DESC
            ) AS name_rank
          FROM message_parties
          JOIN messages ON messages.id = message_parties.message_id
            AND messages.mailbox_address = message_parties.mailbox_address
          WHERE message_parties.mailbox_address = ${mailbox}
            AND ${address === null ? sql`1 = 1` : sql`message_parties.address = ${address}`}
            AND (
              (message_parties.direction = 'from' AND messages.state = 'received')
              OR (message_parties.direction = 'to' AND messages.state = 'sent')
            )
        `

        const selectContacts = (options: {
          address: EmailAddress | null
          conditions: readonly Fragment[]
          limit: number
          mailbox: EmailAddress
        }) =>
          sql<ContactRow>`
            WITH ranked AS (${rankedParties(options.mailbox, options.address)}),
            contacts AS (
              SELECT
                ranked.address AS address,
                min(ranked.at) AS first_contact_at,
                max(ranked.at) AS last_message_at,
                max(CASE WHEN ranked.direction = 'to' THEN ranked.at END) AS last_sent_at,
                max(CASE WHEN ranked.direction = 'from' THEN ranked.at END) AS last_received_at,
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
                coalesce(contact_notes.note, '') AS note
              FROM contacts
              LEFT JOIN contact_notes ON contact_notes.mailbox_address = ${options.mailbox}
                AND contact_notes.address = contacts.address
            )
            SELECT * FROM summaries
            WHERE ${sql.and([sql`1 = 1`, ...options.conditions])}
            ORDER BY last_message_at DESC, address ASC
            LIMIT ${options.limit}
          `

        const conditionsOf = (query: Omit<ContactQuery, 'cursor'>) => {
          const conditions: Fragment[] = []

          switch (query.filter._tag) {
            case 'all':
              break

            case 'replied':
              conditions.push(sql`first_direction = 'to' AND received_count > 0`)
              break

            case 'status':
              conditions.push(sql`status = ${query.filter.status}`)
              break

            case 'waiting':
              conditions.push(sql`(
                last_sent_at IS NOT NULL
                AND (last_received_at IS NULL OR last_sent_at > last_received_at)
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

        return ContactQueries.of({
          countNewAddressesSince: timed(
            'countNewAddressesSince',
            (mailbox: EmailAddress, since: string) =>
              sql<{ count: number }>`
                WITH ranked AS (${rankedParties(mailbox, null)})
                SELECT count(*) AS count FROM ranked
                WHERE first_rank = 1 AND direction = 'to' AND at >= ${since}
              `.pipe(Effect.map((rows) => rows[0]?.count ?? 0))
          ),

          exportContacts: timed(
            'exportContacts',
            (query: Omit<ContactQuery, 'cursor'>, limit: number) =>
              selectContacts({
                address: null,
                conditions: conditionsOf(query),
                limit,
                mailbox: query.mailbox
              }).pipe(Effect.map((rows) => rows.map(toContact)))
          ),

          findContact: timed(
            'findContact',
            (mailbox: EmailAddress, address: EmailAddress) =>
              selectContacts({ address, conditions: [], limit: 1, mailbox }).pipe(
                Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), toContact))
              )
          ),

          listContacts: timed('listContacts', (query: ContactQuery) =>
            Effect.gen(function* () {
              const conditions = conditionsOf(query)
              const cursor =
                query.cursor === null ? Option.none() : readCursor(query.cursor)

              if (Option.isSome(cursor)) {
                const [lastMessageAt, address] = cursor.value

                conditions.push(sql`(
                  last_message_at < ${lastMessageAt}
                  OR (last_message_at = ${lastMessageAt} AND address > ${address})
                )`)
              }

              const rows = yield* selectContacts({
                address: null,
                conditions,
                limit: pageSize + 1,
                mailbox: query.mailbox
              })
              const page = rows.slice(0, pageSize)
              const last = page.at(-1)

              return {
                contacts: page.map(toContact),
                nextCursor:
                  rows.length > pageSize && last !== undefined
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
              change: { note?: string; status?: ContactStatus },
              person: EmailAddress
            ) =>
              Effect.gen(function* () {
                const now = new Date(yield* Clock.currentTimeMillis).toISOString()
                const note = change.note ?? null
                const status = change.status ?? null

                yield* sql`
                  INSERT INTO contact_notes (
                    mailbox_address, address, status, note, updated_by, updated_at
                  ) VALUES (
                    ${mailbox}, ${address}, ${status ?? 'none'}, ${note ?? ''},
                    ${person}, ${now}
                  )
                  ON CONFLICT (mailbox_address, address) DO UPDATE SET
                    status = coalesce(${status}, contact_notes.status),
                    note = coalesce(${note}, contact_notes.note),
                    updated_by = excluded.updated_by,
                    updated_at = excluded.updated_at
                `
              })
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
                      AND message_parties.address = ${address}
                      AND (
                        (message_parties.direction = 'from' AND messages.state = 'received')
                        OR (message_parties.direction = 'to' AND messages.state = 'sent')
                      )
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
