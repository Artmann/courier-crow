import { CurrentState, EmailAddress } from '@mailbox/core'
import type { Change } from '@mailbox/core'
import { Context, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import type { SqlError } from 'effect/sql/SqlError'

import { timed } from './database-timeout'
import type { DatabaseTimeout } from './database-timeout'

// D1 has no transactions. Every write here is an upsert or a delete that
// tolerates missing rows, so a failed run is repaired by running it again.
// purgeMailbox deletes the mailbox row last for the same reason.
// Every public method fails with DatabaseTimeout after 10 seconds.

export class MailboxNotArchived extends Schema.TaggedError<MailboxNotArchived>()(
  'MailboxNotArchived',
  { address: EmailAddress }
) {}

export class MailboxNotFound extends Schema.TaggedError<MailboxNotFound>()(
  'MailboxNotFound',
  { address: EmailAddress }
) {}

const decodeCurrentState = Schema.decodeUnknownSync(CurrentState)
const decodeEmailAddress = Schema.decodeUnknownSync(EmailAddress)

interface DirectoryRepositoryShape {
  // Safe to run twice: every change is an upsert or a delete that tolerates
  // missing rows. D1 has no interactive transactions, so a failed run is
  // repaired by running the same changes again.
  applyChanges: (
    changes: readonly Change[]
  ) => Effect.Effect<void, DatabaseTimeout | SqlError>
  currentState: () => Effect.Effect<CurrentState, DatabaseTimeout | SqlError>
  findActiveMailbox: (
    address: EmailAddress
  ) => Effect.Effect<
    Option.Option<{ address: EmailAddress }>,
    DatabaseTimeout | SqlError
  >
  findMailbox: (
    address: EmailAddress
  ) => Effect.Effect<
    Option.Option<'active' | 'archived'>,
    DatabaseTimeout | SqlError
  >
  mailboxesFor: (
    person: EmailAddress
  ) => Effect.Effect<
    readonly { address: EmailAddress; unreadCount: number }[],
    DatabaseTimeout | SqlError
  >
  // Deletes the rows of an archived mailbox, the mailbox row last. Use
  // purgeMailboxAndMail to delete the stored mail as well.
  purgeMailbox: (
    address: EmailAddress
  ) => Effect.Effect<
    { deletedMessages: number },
    DatabaseTimeout | MailboxNotArchived | MailboxNotFound | SqlError
  >
}

export class DirectoryRepository extends Context.Service<
  DirectoryRepository,
  DirectoryRepositoryShape
>()('DirectoryRepository') {
  static readonly layer: Layer.Layer<DirectoryRepository, never, SqlClient> =
    Layer.effect(
      DirectoryRepository,
      Effect.gen(function* () {
        const sql = yield* SqlClient

        const applyChange = (change: Change): Effect.Effect<void, SqlError> => {
          switch (change._tag) {
            case 'AddDomain':
              return sql`
                INSERT INTO domains (name, state) VALUES (${change.domain}, 'active')
                ON CONFLICT (name) DO UPDATE SET state = 'active'
              `.pipe(Effect.asVoid)

            case 'AddMailbox':
              return sql`
                INSERT INTO mailboxes (address, domain, state)
                VALUES (${change.address}, ${change.domain}, 'active')
                ON CONFLICT (address) DO NOTHING
              `.pipe(Effect.asVoid)

            case 'AddPerson':
              return sql`
                INSERT INTO people (email, name) VALUES (${change.email}, ${change.name})
                ON CONFLICT (email) DO UPDATE SET name = excluded.name
              `.pipe(Effect.asVoid)

            case 'ArchiveMailbox':
              return sql`
                UPDATE mailboxes SET state = 'archived' WHERE address = ${change.address}
              `.pipe(Effect.asVoid)

            case 'GrantAccess':
              return sql`
                INSERT INTO mailbox_access (mailbox_address, person_email)
                VALUES (${change.mailbox}, ${change.person})
                ON CONFLICT DO NOTHING
              `.pipe(Effect.asVoid)

            case 'RemoveDomain':
              return sql`DELETE FROM domains WHERE name = ${change.domain}`.pipe(
                Effect.asVoid
              )

            case 'RemovePerson':
              return Effect.gen(function* () {
                yield* sql`DELETE FROM mailbox_access WHERE person_email = ${change.email}`
                yield* sql`DELETE FROM people WHERE email = ${change.email}`
              })

            case 'RenamePerson':
              return sql`
                UPDATE people SET name = ${change.name} WHERE email = ${change.email}
              `.pipe(Effect.asVoid)

            case 'RestoreMailbox':
              return sql`
                UPDATE mailboxes SET state = 'active' WHERE address = ${change.address}
              `.pipe(Effect.asVoid)

            case 'RevokeAccess':
              return sql`
                DELETE FROM mailbox_access
                WHERE mailbox_address = ${change.mailbox} AND person_email = ${change.person}
              `.pipe(Effect.asVoid)
          }
        }

        return DirectoryRepository.of({
          applyChanges: timed('applyChanges', (changes: readonly Change[]) =>
            Effect.forEach(changes, applyChange, { discard: true })
          ),

          currentState: timed('currentState', () =>
            Effect.gen(function* () {
              const domains = yield* sql<{ name: string }>`
                SELECT name FROM domains ORDER BY name
              `
              const mailboxes = yield* sql<{
                address: string
                domain: string
                state: string
              }>`SELECT address, domain, state FROM mailboxes ORDER BY address`
              const access = yield* sql<{
                mailbox_address: string
                person_email: string
              }>`
                SELECT mailbox_address, person_email FROM mailbox_access
                ORDER BY mailbox_address, person_email
              `
              const people = yield* sql<{ email: string; name: string }>`
                SELECT email, name FROM people ORDER BY email
              `

              return decodeCurrentState({
                domains: domains.map((row) => row.name),
                mailboxes: mailboxes.map((mailbox) => ({
                  address: mailbox.address,
                  domain: mailbox.domain,
                  people: access
                    .filter((row) => row.mailbox_address === mailbox.address)
                    .map((row) => row.person_email),
                  state: mailbox.state
                })),
                people
              })
            })
          ),

          findActiveMailbox: timed('findActiveMailbox', (address: EmailAddress) =>
            sql<{ address: string }>`
              SELECT address FROM mailboxes
              WHERE address = ${address} AND state = 'active'
            `.pipe(
              Effect.map((rows) => {
                const row = rows[0]

                return row === undefined
                  ? Option.none()
                  : Option.some({ address: decodeEmailAddress(row.address) })
              })
            )
          ),

          findMailbox: timed('findMailbox', (address: EmailAddress) =>
            sql<{ state: 'active' | 'archived' }>`
              SELECT state FROM mailboxes WHERE address = ${address}
            `.pipe(Effect.map((rows) => Option.fromNullishOr(rows[0]?.state)))
          ),

          mailboxesFor: timed('mailboxesFor', (person: EmailAddress) =>
            sql<{ address: string; unread_count: number }>`
              SELECT
                mailboxes.address AS address,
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
                AND mailboxes.state = 'active'
              ORDER BY mailboxes.address
            `.pipe(
              Effect.map((rows) =>
                rows.map((row) => ({
                  address: decodeEmailAddress(row.address),
                  unreadCount: row.unread_count
                }))
              )
            )
          ),

          purgeMailbox: timed('purgeMailbox', (address: EmailAddress) =>
            Effect.gen(function* () {
              const mailboxes = yield* sql<{ state: string }>`
                SELECT state FROM mailboxes WHERE address = ${address}
              `
              const mailbox = mailboxes[0]

              if (mailbox === undefined) {
                return yield* Effect.fail(new MailboxNotFound({ address }))
              }

              if (mailbox.state !== 'archived') {
                return yield* Effect.fail(new MailboxNotArchived({ address }))
              }

              const counts = yield* sql<{ total: number }>`
                SELECT count(*) AS total FROM messages
                WHERE mailbox_address = ${address}
              `

              // The mailbox row goes last, so a retry after a failure still
              // finds it, archived, and finishes the job.
              yield* sql`DELETE FROM attachments WHERE mailbox_address = ${address}`
              yield* sql`DELETE FROM messages WHERE mailbox_address = ${address}`
              yield* sql`DELETE FROM threads WHERE mailbox_address = ${address}`
              yield* sql`DELETE FROM mailbox_access WHERE mailbox_address = ${address}`
              yield* sql`DELETE FROM mailboxes WHERE address = ${address}`

              return { deletedMessages: counts[0]?.total ?? 0 }
            })
          )
        })
      })
    )
}
