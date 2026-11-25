import type { EmailAddress, ThreadId } from '@couriercrow/core'
import { Context, Effect, Layer, Option } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import type { SqlError } from 'effect/sql/SqlError'

import { timed } from './database-timeout'
import { storedAddress } from './stored-address'
import type { DatabaseTimeout } from './database-timeout'

// Small lookups the read endpoints need to decide who may see what. Every
// public method fails with DatabaseTimeout after 10 seconds.

// Stored addresses never fail to read; see stored-address.ts.
const decodeEmailAddress = storedAddress

type Failure = DatabaseTimeout | SqlError

interface ReadingQueriesShape {
  findAttachment: (id: string) => Effect.Effect<
    Option.Option<{
      contentType: string
      filename: string
      mailbox: EmailAddress
      storageKey: string
    }>,
    Failure
  >
  // The raw key is null for mail that was sent from here.
  findMessage: (id: string) => Effect.Effect<
    Option.Option<{ mailbox: EmailAddress; rawKey: string | null }>,
    Failure
  >
  findPerson: (
    email: EmailAddress
  ) => Effect.Effect<Option.Option<{ name: string }>, Failure>
  // Only threads that have a message count, like everywhere else.
  findThreadMailbox: (
    id: ThreadId
  ) => Effect.Effect<Option.Option<EmailAddress>, Failure>
  // False for a mailbox that is being purged: for people it does not exist
  // any more, on every reading and sending endpoint.
  hasAccess: (
    person: EmailAddress,
    mailbox: EmailAddress
  ) => Effect.Effect<boolean, Failure>
  // Every mailbox the person has access to, archived ones included, ordered
  // by address. A mailbox that is being purged is left out.
  mailboxesOf: (person: EmailAddress) => Effect.Effect<
    readonly {
      address: EmailAddress
      state: 'active' | 'archived'
      unreadCount: number
    }[],
    Failure
  >
}

export class ReadingQueries extends Context.Service<
  ReadingQueries,
  ReadingQueriesShape
>()('ReadingQueries') {
  static readonly layer: Layer.Layer<ReadingQueries, never, SqlClient> =
    Layer.effect(
      ReadingQueries,
      Effect.gen(function* () {
        const sql = yield* SqlClient

        return ReadingQueries.of({
          findAttachment: timed('findAttachment', (id: string) =>
            sql<{
              content_type: string
              filename: string
              mailbox_address: string
              storage_key: string
            }>`
              SELECT mailbox_address, filename, content_type, storage_key
              FROM attachments
              WHERE id = ${id}
                AND EXISTS (
                  SELECT 1 FROM messages
                  WHERE messages.id = attachments.message_id
                    AND messages.mailbox_address = attachments.mailbox_address
                )
            `.pipe(
              Effect.map((rows) => {
                const row = rows[0]

                return row === undefined
                  ? Option.none()
                  : Option.some({
                      contentType: row.content_type,
                      filename: row.filename,
                      mailbox: decodeEmailAddress(row.mailbox_address),
                      storageKey: row.storage_key
                    })
              })
            )
          ),

          findMessage: timed('findMessage', (id: string) =>
            sql<{ mailbox_address: string; raw_key: string | null }>`
              SELECT mailbox_address, raw_key FROM messages WHERE id = ${id}
            `.pipe(
              Effect.map((rows) => {
                const row = rows[0]

                return row === undefined
                  ? Option.none()
                  : Option.some({
                      mailbox: decodeEmailAddress(row.mailbox_address),
                      rawKey: row.raw_key
                    })
              })
            )
          ),

          findPerson: timed('findPerson', (email: EmailAddress) =>
            sql<{ name: string }>`
              SELECT name FROM people WHERE email = ${email}
            `.pipe(
              Effect.map((rows) => {
                const row = rows[0]

                return row === undefined
                  ? Option.none()
                  : Option.some({ name: row.name })
              })
            )
          ),

          findThreadMailbox: timed('findThreadMailbox', (id: ThreadId) =>
            sql<{ mailbox_address: string }>`
              SELECT mailbox_address FROM threads
              WHERE id = ${id}
                AND EXISTS (
                  SELECT 1 FROM messages
                  WHERE messages.thread_id = threads.id
                    AND messages.mailbox_address = threads.mailbox_address
                )
            `.pipe(
              Effect.map((rows) => {
                const row = rows[0]

                return row === undefined
                  ? Option.none()
                  : Option.some(decodeEmailAddress(row.mailbox_address))
              })
            )
          ),

          hasAccess: timed(
            'hasAccess',
            (person: EmailAddress, mailbox: EmailAddress) =>
              sql<{ found: number }>`
                SELECT 1 AS found FROM mailbox_access
                JOIN mailboxes ON mailboxes.address = mailbox_access.mailbox_address
                WHERE mailbox_access.person_email = ${person}
                  AND mailbox_access.mailbox_address = ${mailbox}
                  AND mailboxes.state <> 'purging'
              `.pipe(Effect.map((rows) => rows.length > 0))
          ),

          mailboxesOf: timed('mailboxesOf', (person: EmailAddress) =>
            sql<{
              address: string
              state: 'active' | 'archived'
              unread_count: number
            }>`
              SELECT
                mailboxes.address AS address,
                mailboxes.state AS state,
                (
                  SELECT count(*) FROM threads
                  WHERE threads.mailbox_address = mailboxes.address
                    AND threads.is_read = 0
                    AND threads.is_archived = 0
                    AND EXISTS (
                      SELECT 1 FROM messages
                      WHERE messages.thread_id = threads.id
                        AND messages.mailbox_address = threads.mailbox_address
                    )
                ) AS unread_count
              FROM mailbox_access
              JOIN mailboxes ON mailboxes.address = mailbox_access.mailbox_address
              WHERE mailbox_access.person_email = ${person}
                AND mailboxes.state <> 'purging'
              ORDER BY mailboxes.address
            `.pipe(
              Effect.map((rows) =>
                rows.map((row) => ({
                  address: decodeEmailAddress(row.address),
                  state: row.state,
                  unreadCount: row.unread_count
                }))
              )
            )
          )
        })
      })
    )
}
