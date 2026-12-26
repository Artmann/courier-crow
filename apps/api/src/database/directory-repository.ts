import { CurrentState, EmailAddress } from '@couriercrow/core'
import type { Change } from '@couriercrow/core'
import { Context, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import type { SqlError } from 'effect/sql/SqlError'

import { timed } from './database-timeout'
import { storedAddress } from './stored-address'
import type { DatabaseTimeout } from './database-timeout'

// D1 has no transactions. Every write here is an upsert or a delete that
// tolerates missing rows, so a failed run is repaired by running it again.
//
// A purge marks the mailbox purging first (archived to purging, one
// conditional update), then deletes its rows in chunks of at most 500 per
// statement, and the mailbox row last. A purging mailbox is never restored
// and receives nothing, so nothing new can appear while the rows go, and
// running the purge again finishes it.
// Every public method fails with DatabaseTimeout after 10 seconds.

export class MailboxBeingPurged extends Schema.TaggedError<MailboxBeingPurged>()(
  'MailboxBeingPurged',
  { address: EmailAddress }
) {}

export class MailboxNotArchived extends Schema.TaggedError<MailboxNotArchived>()(
  'MailboxNotArchived',
  { address: EmailAddress }
) {}

export class MailboxNotFound extends Schema.TaggedError<MailboxNotFound>()(
  'MailboxNotFound',
  { address: EmailAddress }
) {}

const decodeCurrentState = Schema.decodeUnknownSync(CurrentState)
// Stored addresses never fail to read; see stored-address.ts.
const decodeEmailAddress = storedAddress

interface DirectoryRepositoryShape {
  // Safe to run twice: every change is an upsert or a delete that tolerates
  // missing rows. D1 has no interactive transactions, so a failed run is
  // repaired by running the same changes again.
  // Fails with MailboxBeingPurged, before anything is applied, when the list
  // restores a mailbox that is being purged.
  applyChanges: (
    changes: readonly Change[]
  ) => Effect.Effect<void, DatabaseTimeout | MailboxBeingPurged | SqlError>
  currentState: () => Effect.Effect<CurrentState, DatabaseTimeout | SqlError>
  findActiveMailbox: (
    address: EmailAddress
  ) => Effect.Effect<
    Option.Option<{ address: EmailAddress }>,
    DatabaseTimeout | SqlError
  >
  // The app whose service token has this client id. One indexed query.
  findAppByClientId: (
    clientId: string
  ) => Effect.Effect<Option.Option<{ name: string }>, DatabaseTimeout | SqlError>
  findMailbox: (
    address: EmailAddress
  ) => Effect.Effect<
    Option.Option<'active' | 'archived' | 'purging'>,
    DatabaseTimeout | SqlError
  >
  // Deletes the access rows and the mailbox row of a purging mailbox whose
  // mail rows are gone. False when there was no such mailbox.
  finishPurge: (
    address: EmailAddress
  ) => Effect.Effect<boolean, DatabaseTimeout | SqlError>
  // Up to 500 rows of the mailbox from the first of these tables that still
  // has some: attachments, message_parties, contact_notes, snippets,
  // messages, threads. Each table is one statement; one that is empty already costs a
  // statement more. isEmpty when there was nothing left to delete.
  purgeChunk: (
    address: EmailAddress
  ) => Effect.Effect<
    { deletedMessages: number; isEmpty: boolean },
    DatabaseTimeout | SqlError
  >
  // Marks an archived mailbox purging. A mailbox that is purging already
  // passes, so a purge that stopped can be run again.
  startPurge: (
    address: EmailAddress
  ) => Effect.Effect<
    void,
    DatabaseTimeout | MailboxNotArchived | MailboxNotFound | SqlError
  >
}

// The most rows one purge statement deletes, so each stays well within the
// database timeout.
const purgeChunkSize = 500

export class DirectoryRepository extends Context.Service<
  DirectoryRepository,
  DirectoryRepositoryShape
>()('DirectoryRepository') {
  static readonly layer: Layer.Layer<DirectoryRepository, never, SqlClient> =
    Layer.effect(
      DirectoryRepository,
      Effect.gen(function* () {
        const sql = yield* SqlClient

        // Makes the rows of one app's list match the wanted values: missing
        // rows first, then the ones no longer wanted, so a value that stays
        // is never missing in between. The list is one bound JSON value, so
        // this is two statements however long it is: within D1's limit on
        // bound values and on queries per invocation.
        const replaceAppList = (options: {
          appName: string
          column: 'address' | 'person_email'
          table: 'app_senders' | 'app_viewers'
          values: readonly string[]
        }): Effect.Effect<void, SqlError> =>
          Effect.gen(function* () {
            const { appName, column, table, values } = options
            const list = JSON.stringify([...new Set(values)])

            yield* sql`
              INSERT INTO ${sql(table)} (app_name, ${sql(column)})
              SELECT ${appName}, value FROM json_each(${list})
              WHERE EXISTS (SELECT 1 FROM apps WHERE name = ${appName})
              ON CONFLICT DO NOTHING
            `
            yield* sql`
              DELETE FROM ${sql(table)}
              WHERE app_name = ${appName}
                AND ${sql(column)} NOT IN (SELECT value FROM json_each(${list}))
            `
          })

        const applyChange = (change: Change): Effect.Effect<void, SqlError> => {
          switch (change._tag) {
            // An app that is there already moves to the domain and keeps its
            // client id, senders and viewers.
            case 'AddApp':
              return sql`
                INSERT INTO apps (name, domain) VALUES (${change.name}, ${change.domain})
                ON CONFLICT (name) DO UPDATE SET domain = excluded.domain
              `.pipe(Effect.asVoid)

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

            // Only an active mailbox: a purging one never goes back to
            // archived.
            case 'ArchiveMailbox':
              return sql`
                UPDATE mailboxes SET state = 'archived'
                WHERE address = ${change.address} AND state = 'active'
              `.pipe(Effect.asVoid)

            case 'GrantAccess':
              return sql`
                INSERT INTO mailbox_access (mailbox_address, person_email)
                VALUES (${change.mailbox}, ${change.person})
                ON CONFLICT DO NOTHING
              `.pipe(Effect.asVoid)

            // The app row goes last, so a run that stops still lists the app
            // and the next run finishes. Its log rows are kept.
            case 'RemoveApp':
              return Effect.gen(function* () {
                yield* sql`DELETE FROM app_senders WHERE app_name = ${change.name}`
                yield* sql`DELETE FROM app_viewers WHERE app_name = ${change.name}`
                yield* sql`DELETE FROM apps WHERE name = ${change.name}`
              })

            case 'RemoveDomain':
              return sql`DELETE FROM domains WHERE name = ${change.domain}`.pipe(
                Effect.asVoid
              )

            case 'RemovePerson':
              return Effect.gen(function* () {
                yield* sql`DELETE FROM mailbox_access WHERE person_email = ${change.email}`
                yield* sql`DELETE FROM app_viewers WHERE person_email = ${change.email}`
                yield* sql`DELETE FROM people WHERE email = ${change.email}`
              })

            case 'RenamePerson':
              return sql`
                UPDATE people SET name = ${change.name} WHERE email = ${change.email}
              `.pipe(Effect.asVoid)

            // Only an archived mailbox: a purging one stays purging, even when
            // its purge started after applyChanges checked it.
            case 'RestoreMailbox':
              return sql`
                UPDATE mailboxes SET state = 'active'
                WHERE address = ${change.address} AND state = 'archived'
              `.pipe(Effect.asVoid)

            case 'RevokeAccess':
              return sql`
                DELETE FROM mailbox_access
                WHERE mailbox_address = ${change.mailbox} AND person_email = ${change.person}
              `.pipe(Effect.asVoid)

            case 'SetAppClient':
              return sql`
                UPDATE apps SET client_id = ${change.clientId} WHERE name = ${change.name}
              `.pipe(Effect.asVoid)

            case 'SetAppSenders':
              return replaceAppList({
                appName: change.name,
                column: 'address',
                table: 'app_senders',
                values: change.senders
              })

            case 'SetAppSeries':
              return sql`
                UPDATE apps SET
                  series_from = ${change.series?.from ?? null},
                  series_postal_address = ${change.series?.postalAddress ?? null}
                WHERE name = ${change.name}
              `.pipe(Effect.asVoid)

            case 'SetAppViewers':
              return replaceAppList({
                appName: change.name,
                column: 'person_email',
                table: 'app_viewers',
                values: change.viewers
              })

            case 'SetSeriesProvider':
              return (
                change.provider === null
                  ? sql`DELETE FROM deployment_settings WHERE name = 'series_provider'`
                  : sql`
                      INSERT INTO deployment_settings (name, value)
                      VALUES ('series_provider', ${change.provider})
                      ON CONFLICT (name) DO UPDATE SET value = excluded.value
                    `
              ).pipe(Effect.asVoid)
          }
        }

        return DirectoryRepository.of({
          applyChanges: timed('applyChanges', (changes: readonly Change[]) =>
            Effect.gen(function* () {
              const restored = changes.flatMap((change) =>
                change._tag === 'RestoreMailbox' ? [change.address] : []
              )

              if (restored.length > 0) {
                const purging = yield* sql<{ address: string }>`
                  SELECT address FROM mailboxes
                  WHERE state = 'purging' AND ${sql.in('address', restored)}
                  ORDER BY address
                `
                const first = purging[0]

                if (first !== undefined) {
                  return yield* Effect.fail(
                    new MailboxBeingPurged({
                      address: decodeEmailAddress(first.address)
                    })
                  )
                }
              }

              yield* Effect.forEach(changes, applyChange, { discard: true })
            })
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
              const apps = yield* sql<{
                client_id: string | null
                domain: string
                name: string
                series_from: string | null
                series_postal_address: string | null
              }>`
                SELECT name, domain, client_id, series_from, series_postal_address
                FROM apps ORDER BY name
              `
              const settings = yield* sql<{ value: string }>`
                SELECT value FROM deployment_settings WHERE name = 'series_provider'
              `
              const senders = yield* sql<{ address: string; app_name: string }>`
                SELECT app_name, address FROM app_senders ORDER BY app_name, address
              `
              const viewers = yield* sql<{
                app_name: string
                person_email: string
              }>`
                SELECT app_name, person_email FROM app_viewers
                ORDER BY app_name, person_email
              `

              return decodeCurrentState({
                apps: apps.map((app) => ({
                  clientId: app.client_id,
                  domain: app.domain,
                  name: app.name,
                  senders: senders
                    .filter((row) => row.app_name === app.name)
                    .map((row) => row.address),
                  series:
                    app.series_from === null || app.series_postal_address === null
                      ? null
                      : {
                          from: app.series_from,
                          postalAddress: app.series_postal_address
                        },
                  viewers: viewers
                    .filter((row) => row.app_name === app.name)
                    .map((row) => row.person_email)
                })),
                domains: domains.map((row) => row.name),
                mailboxes: mailboxes.map((mailbox) => ({
                  address: mailbox.address,
                  domain: mailbox.domain,
                  people: access
                    .filter((row) => row.mailbox_address === mailbox.address)
                    .map((row) => row.person_email),
                  state: mailbox.state
                })),
                people,
                seriesProvider: settings[0]?.value ?? null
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

          findAppByClientId: timed('findAppByClientId', (clientId: string) =>
            sql<{ name: string }>`
              SELECT name FROM apps WHERE client_id = ${clientId}
            `.pipe(
              Effect.map((rows) =>
                Option.map(Option.fromNullishOr(rows[0]), (row) => ({
                  name: row.name
                }))
              )
            )
          ),

          findMailbox: timed('findMailbox', (address: EmailAddress) =>
            sql<{ state: 'active' | 'archived' | 'purging' }>`
              SELECT state FROM mailboxes WHERE address = ${address}
            `.pipe(Effect.map((rows) => Option.fromNullishOr(rows[0]?.state)))
          ),

          // The mailbox row goes last, so a run that stops still finds it,
          // purging, and the next run finishes the job.
          finishPurge: timed('finishPurge', (address: EmailAddress) =>
            Effect.gen(function* () {
              yield* sql`DELETE FROM mailbox_access WHERE mailbox_address = ${address}`

              const deleted = yield* sql<{ address: string }>`
                DELETE FROM mailboxes WHERE address = ${address} AND state = 'purging'
                RETURNING address
              `

              return deleted.length > 0
            })
          ),

          purgeChunk: timed('purgeChunk', (address: EmailAddress) =>
            Effect.gen(function* () {
              const attachments = yield* sql<{ id: string }>`
                DELETE FROM attachments WHERE id IN (
                  SELECT id FROM attachments WHERE mailbox_address = ${address}
                  LIMIT ${purgeChunkSize}
                )
                RETURNING id
              `

              if (attachments.length > 0) {
                return { deletedMessages: 0, isEmpty: false }
              }

              for (const table of ['message_parties', 'contact_notes', 'snippets'] as const) {
                const deleted = yield* sql<{ mailbox_address: string }>`
                  DELETE FROM ${sql(table)} WHERE rowid IN (
                    SELECT rowid FROM ${sql(table)} WHERE mailbox_address = ${address}
                    LIMIT ${purgeChunkSize}
                  )
                  RETURNING mailbox_address
                `

                if (deleted.length > 0) {
                  return { deletedMessages: 0, isEmpty: false }
                }
              }

              const messages = yield* sql<{ provider_message_id: string | null }>`
                DELETE FROM messages WHERE sequence IN (
                  SELECT sequence FROM messages WHERE mailbox_address = ${address}
                  LIMIT ${purgeChunkSize}
                )
                RETURNING provider_message_id
              `

              if (messages.length > 0) {
                const providerIds = messages.flatMap((message) =>
                  message.provider_message_id === null ? [] : [message.provider_message_id]
                )

                // When this fails, the daily run removes what is left.
                yield* sql`
                  DELETE FROM delivery_problems WHERE provider_message_id IN (
                    SELECT value FROM json_each(${JSON.stringify(providerIds)})
                  )
                `

                return { deletedMessages: messages.length, isEmpty: false }
              }

              const threads = yield* sql<{ id: string }>`
                DELETE FROM threads WHERE id IN (
                  SELECT id FROM threads WHERE mailbox_address = ${address}
                  LIMIT ${purgeChunkSize}
                )
                RETURNING id
              `

              return { deletedMessages: 0, isEmpty: threads.length === 0 }
            })
          ),

          startPurge: timed('startPurge', (address: EmailAddress) =>
            Effect.gen(function* () {
              yield* sql`
                UPDATE mailboxes SET state = 'purging'
                WHERE address = ${address} AND state = 'archived'
              `

              const rows = yield* sql<{ state: string }>`
                SELECT state FROM mailboxes WHERE address = ${address}
              `
              const mailbox = rows[0]

              if (mailbox === undefined) {
                return yield* Effect.fail(new MailboxNotFound({ address }))
              }

              if (mailbox.state !== 'purging') {
                return yield* Effect.fail(new MailboxNotArchived({ address }))
              }
            })
          )
        })
      })
    )
}
