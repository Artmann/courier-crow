import { stripControlCharacters } from '@couriercrow/core'
import type { EmailAddress } from '@couriercrow/core'
import { Context, Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import type { SqlError } from 'effect/sql/SqlError'

import { timed } from './database-timeout'
import type { DatabaseTimeout } from './database-timeout'
import { normalizedAddress, storedAddress } from './stored-address'

type Failure = DatabaseTimeout | SqlError

// blocked: Cloudflare did not send to the address, because of earlier
// problems. bounced: the recipient's server did not take the mail.
// complained: the recipient marked it as spam. failed: anything else.
export type DeliveryProblemKind = 'blocked' | 'bounced' | 'complained' | 'failed'

export interface DeliveryProblem {
  // What the recipient's server answered.
  detail: string | null
  // Trying again cannot help.
  isPermanent: boolean
  kind: DeliveryProblemKind
  occurredAt: string
  recipient: EmailAddress
}

export interface NewDeliveryProblem extends DeliveryProblem {
  providerMessageId: string
}

interface DeliveryProblemQueriesShape {
  // By provider message id, ordered by recipient. Messages without problems
  // are not in the map.
  findByProviderIds: (
    providerMessageIds: readonly string[]
  ) => Effect.Effect<ReadonlyMap<string, readonly DeliveryProblem[]>, Failure>
  // Stores the problem, unless a later one of the same message and recipient
  // is there. A new problem makes the thread of the message unread and takes
  // it out of the archive. Safe to run twice.
  record: (problem: NewDeliveryProblem) => Effect.Effect<void, Failure>
  // Deletes at most `limit` problems from before this time that belong to no
  // message, such as those of mail other programs send from the domain. The
  // number deleted.
  removeUnmatched: (occurredBefore: string, limit: number) => Effect.Effect<number, Failure>
}

// The ids to look up for these messages. One that was never sent has none.
export function providerIdsOf(
  messages: readonly { providerMessageId: string | null }[]
): string[] {
  return messages.flatMap((message) =>
    message.providerMessageId === null ? [] : [message.providerMessageId]
  )
}

interface Row {
  detail: string | null
  is_permanent: number
  kind: DeliveryProblemKind
  occurred_at: string
  provider_message_id: string
  recipient: string
}

const maxDetailLength = 500

function cleanDetail(detail: string | null): string | null {
  const clean = stripControlCharacters(detail ?? '', ' ').replaceAll(/\s+/g, ' ').trim()

  return clean === '' ? null : [...clean].slice(0, maxDetailLength).join('')
}

function toDeliveryProblem(row: Row): DeliveryProblem {
  return {
    detail: row.detail,
    isPermanent: row.is_permanent === 1,
    kind: row.kind,
    occurredAt: row.occurred_at,
    recipient: storedAddress(row.recipient)
  }
}

export class DeliveryProblemQueries extends Context.Service<
  DeliveryProblemQueries,
  DeliveryProblemQueriesShape
>()('DeliveryProblemQueries') {
  static readonly layer: Layer.Layer<DeliveryProblemQueries, never, SqlClient> = Layer.effect(
    DeliveryProblemQueries,
    Effect.gen(function* () {
      const sql = yield* SqlClient

      return DeliveryProblemQueries.of({
        findByProviderIds: timed(
          'findByProviderIds',
          (providerMessageIds: readonly string[]) =>
            Effect.gen(function* () {
              const problems = new Map<string, DeliveryProblem[]>()

              if (providerMessageIds.length === 0) {
                return problems
              }

              // One JSON value: D1 allows 100 bound values a query.
              const rows = yield* sql<Row>`
                SELECT * FROM delivery_problems
                WHERE provider_message_id IN (
                  SELECT value FROM json_each(${JSON.stringify(providerMessageIds)})
                )
                ORDER BY provider_message_id, recipient
              `

              for (const row of rows) {
                const known = problems.get(row.provider_message_id) ?? []

                known.push(toDeliveryProblem(row))
                problems.set(row.provider_message_id, known)
              }

              return problems
            })
        ),

        record: timed('record', (problem: NewDeliveryProblem) =>
          Effect.gen(function* () {
            const recipient = normalizedAddress(problem.recipient)
            const known = (yield* sql<{ kind: DeliveryProblemKind; occurred_at: string }>`
              SELECT kind, occurred_at FROM delivery_problems
              WHERE provider_message_id = ${problem.providerMessageId}
                AND recipient = ${recipient}
            `)[0]
            const isNews =
              known === undefined ||
              (known.kind !== problem.kind && known.occurred_at <= problem.occurredAt)

            // Before the row is written: when that fails, the next try sees
            // no row and marks the thread again.
            if (isNews) {
              yield* sql`
                UPDATE threads SET is_archived = 0, is_read = 0
                WHERE id IN (
                    SELECT thread_id FROM messages
                    WHERE provider_message_id = ${problem.providerMessageId}
                  )
                  AND mailbox_address IN (
                    SELECT mailbox_address FROM messages
                    WHERE provider_message_id = ${problem.providerMessageId}
                  )
              `
            }

            yield* sql`
              INSERT INTO delivery_problems (
                provider_message_id, recipient, kind, is_permanent, detail, occurred_at
              ) VALUES (
                ${problem.providerMessageId}, ${recipient}, ${problem.kind},
                ${problem.isPermanent ? 1 : 0}, ${cleanDetail(problem.detail)},
                ${problem.occurredAt}
              )
              ON CONFLICT (provider_message_id, recipient) DO UPDATE SET
                detail = excluded.detail,
                is_permanent = excluded.is_permanent,
                kind = excluded.kind,
                occurred_at = excluded.occurred_at
              WHERE excluded.occurred_at >= delivery_problems.occurred_at
            `
          })
        ),

        removeUnmatched: timed('removeUnmatched', (occurredBefore: string, limit: number) =>
          sql<{ recipient: string }>`
            DELETE FROM delivery_problems
            WHERE rowid IN (
              SELECT rowid FROM delivery_problems
              WHERE occurred_at <= ${occurredBefore}
                AND NOT EXISTS (
                  SELECT 1 FROM messages
                  WHERE messages.provider_message_id = delivery_problems.provider_message_id
                )
                AND NOT EXISTS (
                  SELECT 1 FROM transactional_messages
                  WHERE transactional_messages.provider_message_id =
                    delivery_problems.provider_message_id
                )
              LIMIT ${limit}
            )
            RETURNING recipient
          `.pipe(Effect.map((rows) => rows.length))
        )
      })
    })
  )
}
