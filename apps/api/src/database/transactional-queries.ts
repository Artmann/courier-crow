import { DomainName, EmailAddress } from '@couriercrow/core'
import { Context, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import type { SqlError } from 'effect/sql/SqlError'

import { timed } from './database-timeout'
import type { DeliveryProblemKind } from './delivery-problem-queries'
import { storedAddress, storedDomain } from './stored-address'
import type { DatabaseTimeout } from './database-timeout'

// Lookups and conditional writes for the mail apps send. Every public method
// fails with DatabaseTimeout after 10 seconds.
//
// D1 has no transactions. The commit points are single statements: the
// insert that claims an idempotency key, and the conditional update that
// claims a failed message again. Exactly one caller wins each.

// Stored addresses and domains never fail to read; see stored-address.ts.
const decodeDomainName = storedDomain
const decodeEmailAddress = storedAddress

type Failure = DatabaseTimeout | SqlError

export type TransactionalState = 'failed' | 'queued' | 'sent'

export interface TransactionalRow {
  appName: string
  contentHash: string
  createdAt: string
  failureReason: string | null
  from: EmailAddress
  id: string
  idempotencyKey: string
  isBodyExpired: boolean
  isOutcomeUncertain: boolean
  providerMessageId: string | null
  // When a send last claimed the row.
  queuedAt: string
  replyTo: EmailAddress | null
  sentAt: string | null
  state: TransactionalState
  subject: string
  templateName: string
  to: EmailAddress
}

export interface TransactionalLogRow extends TransactionalRow {
  deliveryProblemKind: DeliveryProblemKind | null
}

export interface NewTransactionalMessage {
  appName: string
  contentHash: string
  from: EmailAddress
  id: string
  idempotencyKey: string
  // The time of the claim, which is also the time the row was made.
  queuedAt: string
  replyTo: EmailAddress | null
  subject: string
  templateName: string
  to: EmailAddress
}

export interface SendingAppRow {
  domain: DomainName
  name: string
  senders: readonly EmailAddress[]
}

export interface LogQuery {
  appName: string
  cursor: string | null
  search: string | null
  state: 'all' | 'failed'
  // A queued row claimed at or before this time counts as failed.
  stuckBefore: string
}

interface TransactionalQueriesShape {
  // The apps whose log the person may read, ordered by name.
  appsOf: (
    person: EmailAddress
  ) => Effect.Effect<readonly { domain: DomainName; name: string }[], Failure>
  // One statement: a new queued row, unless the app used the key already.
  // The id when this caller made the row, none when the key was taken.
  claim: (
    message: NewTransactionalMessage
  ) => Effect.Effect<Option.Option<string>, Failure>
  // An app as the send endpoint needs it.
  findApp: (name: string) => Effect.Effect<Option.Option<SendingAppRow>, Failure>
  // Whether the app exists, and whether the person views it.
  findAppForViewer: (
    name: string,
    person: EmailAddress
  ) => Effect.Effect<Option.Option<{ isViewer: boolean }>, Failure>
  findById: (
    id: string
  ) => Effect.Effect<Option.Option<TransactionalRow>, Failure>
  findByKey: (
    appName: string,
    idempotencyKey: string
  ) => Effect.Effect<Option.Option<TransactionalRow>, Failure>
  // At most `limit` rows made, and with bodies last written, at or before
  // createdBefore whose bodies are still kept, oldest first.
  findExpiringBodies: (
    createdBefore: string,
    limit: number
  ) => Effect.Effect<readonly { from: EmailAddress; id: string }[], Failure>
  // One conditional UPDATE: queued to failed and uncertain, only while the
  // row is queued and was claimed at or before queuedBefore. True when it
  // moved.
  giveUp: (
    id: string,
    queuedBefore: string,
    reason: string
  ) => Effect.Effect<boolean, Failure>
  // One page of an app's log: 50 rows, newest first. The cursor is the one
  // the page before gave; one this did not make starts from the top.
  listMessages: (
    query: LogQuery
  ) => Effect.Effect<
    { messages: readonly TransactionalLogRow[]; nextCursor: string | null },
    Failure
  >
  // Marks the bodies of these rows as no longer kept, only while they are
  // still kept and still older than createdBefore by both times, so a retry
  // that wrote them meanwhile is not undone.
  markBodiesExpired: (
    ids: readonly string[],
    createdBefore: string
  ) => Effect.Effect<void, Failure>
  // Marks the bodies of a row as kept, written at writtenAt: every send
  // writes them, a retry after the daily run anew.
  markBodiesStored: (id: string, writtenAt: string) => Effect.Effect<void, Failure>
  // Saves a failed send of a queued row. Only a send that worked clears the
  // uncertain flag: a refused retry of an uncertain message may still have
  // been sent the first time.
  //
  // Both outcome writes act only on the claim they belong to (queued at
  // `queuedAt`), so a request that stalled cannot overwrite a later attempt.
  markFailed: (
    id: string,
    reason: string,
    isOutcomeUncertain: boolean,
    queuedAt: string
  ) => Effect.Effect<void, Failure>
  markSent: (
    id: string,
    providerMessageId: string,
    sentAt: string,
    queuedAt: string
  ) => Effect.Effect<void, Failure>
  // One conditional UPDATE: failed to queued, only while the row is failed
  // with this uncertain flag. True for the caller that made the move.
  reclaim: (
    id: string,
    isOutcomeUncertain: boolean,
    queuedAt: string
  ) => Effect.Effect<boolean, Failure>
}

interface Row {
  app_name: string
  body_expired: number
  content_hash: string
  created_at: string
  failure_reason: string | null
  from_address: string
  id: string
  idempotency_key: string
  outcome_uncertain: number
  provider_message_id: string | null
  queued_at: string
  reply_to: string | null
  sent_at: string | null
  state: TransactionalState
  subject: string
  template_name: string
  to_address: string
}

const pageSize = 50

// D1 takes at most 100 bound values in one statement.
const maxBoundIds = 90

function chunks<Item>(items: readonly Item[], size: number): Item[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (unused, index) =>
    items.slice(index * size, (index + 1) * size)
  )
}

function encodeCursor(createdAt: string, id: string): string {
  return btoa(JSON.stringify([createdAt, id]))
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

export function toTransactionalRow(row: Row): TransactionalRow {
  return {
    appName: row.app_name,
    contentHash: row.content_hash,
    createdAt: row.created_at,
    failureReason: row.failure_reason,
    from: decodeEmailAddress(row.from_address),
    id: row.id,
    idempotencyKey: row.idempotency_key,
    isBodyExpired: row.body_expired === 1,
    isOutcomeUncertain: row.outcome_uncertain === 1,
    providerMessageId: row.provider_message_id,
    queuedAt: row.queued_at,
    replyTo: row.reply_to === null ? null : decodeEmailAddress(row.reply_to),
    sentAt: row.sent_at,
    state: row.state,
    subject: row.subject,
    templateName: row.template_name,
    to: decodeEmailAddress(row.to_address)
  }
}

export class TransactionalQueries extends Context.Service<
  TransactionalQueries,
  TransactionalQueriesShape
>()('TransactionalQueries') {
  static readonly layer: Layer.Layer<TransactionalQueries, never, SqlClient> =
    Layer.effect(
      TransactionalQueries,
      Effect.gen(function* () {
        const sql = yield* SqlClient

        const first = (rows: readonly Row[]) =>
          Option.map(Option.fromNullishOr(rows[0]), toTransactionalRow)

        return TransactionalQueries.of({
          appsOf: timed('appsOf', (person: EmailAddress) =>
            sql<{ domain: string; name: string }>`
              SELECT apps.name AS name, apps.domain AS domain FROM apps
              JOIN app_viewers ON app_viewers.app_name = apps.name
              WHERE app_viewers.person_email = ${person}
              ORDER BY apps.name
            `.pipe(
              Effect.map((rows) =>
                rows.map((row) => ({
                  domain: decodeDomainName(row.domain),
                  name: row.name
                }))
              )
            )
          ),

          claim: timed('claim', (message: NewTransactionalMessage) =>
            sql<{ id: string }>`
              INSERT INTO transactional_messages (
                id, app_name, idempotency_key, content_hash, from_address,
                to_address, reply_to, subject, template_name, state,
                created_at, queued_at
              ) VALUES (
                ${message.id}, ${message.appName}, ${message.idempotencyKey},
                ${message.contentHash}, ${message.from}, ${message.to},
                ${message.replyTo}, ${message.subject}, ${message.templateName},
                'queued', ${message.queuedAt}, ${message.queuedAt}
              )
              ON CONFLICT (app_name, idempotency_key) DO NOTHING
              RETURNING id
            `.pipe(
              Effect.map((rows) =>
                Option.map(Option.fromNullishOr(rows[0]), (row) => row.id)
              )
            )
          ),

          findApp: timed('findApp', (name: string) =>
            Effect.gen(function* () {
              const apps = yield* sql<{ domain: string; name: string }>`
                SELECT name, domain FROM apps WHERE name = ${name}
              `
              const app = apps[0]

              if (app === undefined) {
                return Option.none()
              }

              const senders = yield* sql<{ address: string }>`
                SELECT address FROM app_senders WHERE app_name = ${name}
                ORDER BY address
              `

              return Option.some({
                domain: decodeDomainName(app.domain),
                name: app.name,
                senders: senders.map((row) => decodeEmailAddress(row.address))
              })
            })
          ),

          findAppForViewer: timed(
            'findAppForViewer',
            (name: string, person: EmailAddress) =>
              sql<{ is_viewer: number }>`
                SELECT EXISTS (
                  SELECT 1 FROM app_viewers
                  WHERE app_name = apps.name AND person_email = ${person}
                ) AS is_viewer
                FROM apps WHERE name = ${name}
              `.pipe(
                Effect.map((rows) =>
                  Option.map(Option.fromNullishOr(rows[0]), (row) => ({
                    isViewer: row.is_viewer === 1
                  }))
                )
              )
          ),

          findById: timed('findById', (id: string) =>
            sql<Row>`SELECT * FROM transactional_messages WHERE id = ${id}`.pipe(
              Effect.map(first)
            )
          ),

          findByKey: timed('findByKey', (appName: string, idempotencyKey: string) =>
            sql<Row>`
              SELECT * FROM transactional_messages
              WHERE app_name = ${appName} AND idempotency_key = ${idempotencyKey}
            `.pipe(Effect.map(first))
          ),

          findExpiringBodies: timed(
            'findExpiringBodies',
            (createdBefore: string, limit: number) =>
              sql<{ from_address: string; id: string }>`
                SELECT id, from_address FROM transactional_messages
                WHERE body_expired = 0 AND created_at <= ${createdBefore}
                  AND coalesce(body_written_at, created_at) <= ${createdBefore}
                ORDER BY created_at, id
                LIMIT ${limit}
              `.pipe(
                Effect.map((rows) =>
                  rows.map((row) => ({
                    from: decodeEmailAddress(row.from_address),
                    id: row.id
                  }))
                )
              )
          ),

          giveUp: timed(
            'giveUp',
            (id: string, queuedBefore: string, reason: string) =>
              sql<{ id: string }>`
                UPDATE transactional_messages
                SET state = 'failed', outcome_uncertain = 1,
                  failure_reason = ${reason}
                WHERE id = ${id} AND state = 'queued' AND queued_at <= ${queuedBefore}
                RETURNING id
              `.pipe(Effect.map((rows) => rows.length > 0))
          ),

          listMessages: timed('listMessages', (query: LogQuery) =>
            Effect.gen(function* () {
              const conditions = [sql`app_name = ${query.appName}`]

              if (query.state === 'failed') {
                conditions.push(sql`(
                  state = 'failed'
                  OR (state = 'queued' AND queued_at <= ${query.stuckBefore})
                  OR EXISTS (
                    SELECT 1 FROM delivery_problems
                    WHERE delivery_problems.provider_message_id =
                        transactional_messages.provider_message_id
                      AND delivery_problems.kind <> 'complained'
                  )
                )`)
              }

              if (query.search !== null) {
                const pattern = `%${escapeLike(query.search)}%`

                conditions.push(sql`(
                  to_address LIKE ${pattern} ESCAPE '\\'
                  OR subject LIKE ${pattern} ESCAPE '\\'
                )`)
              }

              const cursor =
                query.cursor === null ? Option.none() : readCursor(query.cursor)

              if (Option.isSome(cursor)) {
                const [createdAt, id] = cursor.value

                conditions.push(sql`(
                  created_at < ${createdAt}
                  OR (created_at = ${createdAt} AND id > ${id})
                )`)
              }

              // Mail of an app has one recipient, so one problem at most.
              const rows = yield* sql<Row & { delivery_problem_kind: DeliveryProblemKind | null }>`
                SELECT *, (
                  SELECT kind FROM delivery_problems
                  WHERE delivery_problems.provider_message_id =
                    transactional_messages.provider_message_id
                  LIMIT 1
                ) AS delivery_problem_kind
                FROM transactional_messages
                WHERE ${sql.and(conditions)}
                ORDER BY created_at DESC, id ASC
                LIMIT ${pageSize + 1}
              `
              const page = rows.slice(0, pageSize)
              const last = page.at(-1)

              return {
                messages: page.map((row) => ({
                  ...toTransactionalRow(row),
                  deliveryProblemKind: row.delivery_problem_kind
                })),
                nextCursor:
                  rows.length > pageSize && last !== undefined
                    ? encodeCursor(last.created_at, last.id)
                    : null
              }
            })
          ),

          markBodiesExpired: timed(
            'markBodiesExpired',
            (ids: readonly string[], createdBefore: string) =>
              Effect.forEach(
                chunks(ids, maxBoundIds),
                (chunk) => sql`
                  UPDATE transactional_messages SET body_expired = 1
                  WHERE ${sql.in('id', chunk)}
                    AND body_expired = 0
                    AND created_at <= ${createdBefore}
                    AND coalesce(body_written_at, created_at) <= ${createdBefore}
                `,
                { discard: true }
              )
          ),

          markBodiesStored: timed('markBodiesStored', (id: string, writtenAt: string) =>
            sql`
              UPDATE transactional_messages
              SET body_expired = 0, body_written_at = ${writtenAt}
              WHERE id = ${id}
            `.pipe(Effect.asVoid)
          ),

          markFailed: timed(
            'markFailed',
            (
              id: string,
              reason: string,
              isOutcomeUncertain: boolean,
              queuedAt: string
            ) =>
              sql`
                UPDATE transactional_messages
                SET state = 'failed', failure_reason = ${reason},
                  outcome_uncertain = CASE
                    WHEN ${isOutcomeUncertain ? 1 : 0} = 1 THEN 1
                    ELSE outcome_uncertain
                  END
                WHERE id = ${id} AND state = 'queued' AND queued_at = ${queuedAt}
              `.pipe(Effect.asVoid)
          ),

          markSent: timed(
            'markSent',
            (
              id: string,
              providerMessageId: string,
              sentAt: string,
              queuedAt: string
            ) =>
              sql`
                UPDATE transactional_messages
                SET state = 'sent', provider_message_id = ${providerMessageId},
                  sent_at = ${sentAt}, failure_reason = NULL,
                  outcome_uncertain = 0
                WHERE id = ${id} AND state = 'queued' AND queued_at = ${queuedAt}
              `.pipe(Effect.asVoid)
          ),

          reclaim: timed(
            'reclaim',
            (id: string, isOutcomeUncertain: boolean, queuedAt: string) =>
              sql<{ id: string }>`
                UPDATE transactional_messages
                SET state = 'queued', queued_at = ${queuedAt}
                WHERE id = ${id} AND state = 'failed'
                  AND outcome_uncertain = ${isOutcomeUncertain ? 1 : 0}
                RETURNING id
              `.pipe(Effect.map((rows) => rows.length > 0))
          )
        })
      })
    )
}
