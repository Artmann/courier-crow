import { AppSeriesSettings, DomainName, EmailAddress } from '@mailbox/core'
import type { SeriesProvider } from '@mailbox/core'
import { Context, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import type { SqlError } from 'effect/sql/SqlError'

import { timed } from './database-timeout'
import type { DatabaseTimeout } from './database-timeout'

// Lookups and conditional writes for series. Every public method fails with
// DatabaseTimeout after 10 seconds.
//
// D1 has no transactions. The commit points are single statements:
// - enrolling: the bodies and the step rows are written first, then the
//   enrolment row, with ON CONFLICT on (app, key). Steps whose enrolment row
//   does not exist are never read. The request that lost the race removes
//   its own steps.
// - cancelling and unsubscribing: the enrolment leaves active in one
//   conditional update; its scheduled steps become skipped after that. The
//   scheduler reads steps only of active enrolments, so steps left scheduled
//   by a request that stopped in between never go out, and running it again
//   skips them.

const decodeDomainName = Schema.decodeUnknownSync(DomainName)
const decodeEmailAddress = Schema.decodeUnknownSync(EmailAddress)
const decodeSeries = Schema.decodeUnknownSync(AppSeriesSettings)

type Failure = DatabaseTimeout | SqlError

export type EnrollmentState = 'active' | 'cancelled' | 'finished' | 'unsubscribed'
export type StepState = 'failed' | 'queued' | 'scheduled' | 'sent' | 'skipped'

export interface EnrollmentRow {
  appName: string
  contentHash: string
  createdAt: string
  // The app's domain at enrolment; the bodies are stored under it.
  domain: DomainName
  endedAt: string | null
  id: string
  isBodyExpired: boolean
  key: string
  seriesName: string
  state: EnrollmentState
  to: EmailAddress
}

export interface StepRow {
  dueAt: string
  enrollmentId: string
  failureReason: string | null
  id: string
  isOutcomeUncertain: boolean
  position: number
  providerMessageId: string | null
  queuedAt: string | null
  sentAt: string | null
  state: StepState
  subject: string
}

export interface NewEnrollment {
  appName: string
  contentHash: string
  createdAt: string
  domain: DomainName
  id: string
  key: string
  seriesName: string
  // active, or unsubscribed for an address that is suppressed already.
  state: 'active' | 'unsubscribed'
  to: EmailAddress
}

export interface NewStep {
  dueAt: string
  enrollmentId: string
  id: string
  position: number
  // scheduled, or skipped for an address that is suppressed already.
  state: 'scheduled' | 'skipped'
  subject: string
}

export interface SeriesAppRow {
  domain: DomainName
  name: string
  // The provider of the whole deployment.
  provider: SeriesProvider | null
  series: AppSeriesSettings | null
}

interface SeriesQueriesShape {
  // Cancels an active enrolment and skips its scheduled steps. An enrolment
  // that is not active is left as it is, but its scheduled steps are still
  // skipped, so a cancel that stopped half way finishes when repeated.
  cancel: (
    appName: string,
    key: string,
    endedAt: string
  ) => Effect.Effect<void, Failure>
  // One statement: the enrolment row, unless the app used the key already.
  // True when this caller made it.
  claimEnrollment: (enrollment: NewEnrollment) => Effect.Effect<boolean, Failure>
  // Removes the step rows of an enrolment that has no row: the steps a
  // request wrote before it lost the race for the key.
  deleteOrphanSteps: (enrollmentId: string) => Effect.Effect<void, Failure>
  findEnrollmentById: (
    id: string
  ) => Effect.Effect<Option.Option<EnrollmentRow>, Failure>
  findEnrollmentByKey: (
    appName: string,
    key: string
  ) => Effect.Effect<Option.Option<EnrollmentRow>, Failure>
  findSeriesApp: (name: string) => Effect.Effect<Option.Option<SeriesAppRow>, Failure>
  // One statement per step, each an insert that keeps a row already there.
  insertSteps: (steps: readonly NewStep[]) => Effect.Effect<void, Failure>
  isSuppressed: (
    appName: string,
    address: EmailAddress
  ) => Effect.Effect<boolean, Failure>
  // The steps of an enrolment by position.
  stepsOf: (enrollmentId: string) => Effect.Effect<readonly StepRow[], Failure>
}

export interface EnrollmentRecord {
  app_name: string
  body_expired: number
  content_hash: string
  created_at: string
  domain: string
  ended_at: string | null
  id: string
  key: string
  series_name: string
  state: EnrollmentState
  to_address: string
}

export interface StepRecord {
  due_at: string
  enrollment_id: string
  failure_reason: string | null
  id: string
  outcome_uncertain: number
  position: number
  provider_message_id: string | null
  queued_at: string | null
  sent_at: string | null
  state: StepState
  subject: string
}

export function toEnrollmentRow(row: EnrollmentRecord): EnrollmentRow {
  return {
    appName: row.app_name,
    contentHash: row.content_hash,
    createdAt: row.created_at,
    domain: decodeDomainName(row.domain),
    endedAt: row.ended_at,
    id: row.id,
    isBodyExpired: row.body_expired === 1,
    key: row.key,
    seriesName: row.series_name,
    state: row.state,
    to: decodeEmailAddress(row.to_address)
  }
}

export function toStepRow(row: StepRecord): StepRow {
  return {
    dueAt: row.due_at,
    enrollmentId: row.enrollment_id,
    failureReason: row.failure_reason,
    id: row.id,
    isOutcomeUncertain: row.outcome_uncertain === 1,
    position: row.position,
    providerMessageId: row.provider_message_id,
    queuedAt: row.queued_at,
    sentAt: row.sent_at,
    state: row.state,
    subject: row.subject
  }
}

export class SeriesQueries extends Context.Service<SeriesQueries, SeriesQueriesShape>()(
  'SeriesQueries'
) {
  static readonly layer: Layer.Layer<SeriesQueries, never, SqlClient> = Layer.effect(
    SeriesQueries,
    Effect.gen(function* () {
      const sql = yield* SqlClient

      const firstEnrollment = (rows: readonly EnrollmentRecord[]) =>
        Option.map(Option.fromNullishOr(rows[0]), toEnrollmentRow)

      return SeriesQueries.of({
        cancel: timed('cancel', (appName: string, key: string, endedAt: string) =>
          Effect.gen(function* () {
            yield* sql`
              UPDATE enrollments SET state = 'cancelled', ended_at = ${endedAt}
              WHERE app_name = ${appName} AND key = ${key} AND state = 'active'
            `
            yield* sql`
              UPDATE enrollment_steps SET state = 'skipped'
              WHERE state = 'scheduled' AND enrollment_id IN (
                SELECT id FROM enrollments
                WHERE app_name = ${appName} AND key = ${key} AND state != 'active'
              )
            `
          })
        ),

        claimEnrollment: timed('claimEnrollment', (enrollment: NewEnrollment) =>
          sql<{ id: string }>`
            INSERT INTO enrollments (
              id, app_name, key, series_name, to_address, domain, content_hash,
              state, created_at, ended_at
            ) VALUES (
              ${enrollment.id}, ${enrollment.appName}, ${enrollment.key},
              ${enrollment.seriesName}, ${enrollment.to}, ${enrollment.domain},
              ${enrollment.contentHash}, ${enrollment.state}, ${enrollment.createdAt},
              ${enrollment.state === 'active' ? null : enrollment.createdAt}
            )
            ON CONFLICT (app_name, key) DO NOTHING
            RETURNING id
          `.pipe(Effect.map((rows) => rows.length > 0))
        ),

        deleteOrphanSteps: timed('deleteOrphanSteps', (enrollmentId: string) =>
          sql`
            DELETE FROM enrollment_steps
            WHERE enrollment_id = ${enrollmentId}
              AND NOT EXISTS (SELECT 1 FROM enrollments WHERE id = ${enrollmentId})
          `.pipe(Effect.asVoid)
        ),

        findEnrollmentById: timed('findEnrollmentById', (id: string) =>
          sql<EnrollmentRecord>`SELECT * FROM enrollments WHERE id = ${id}`.pipe(
            Effect.map(firstEnrollment)
          )
        ),

        findEnrollmentByKey: timed('findEnrollmentByKey', (appName: string, key: string) =>
          sql<EnrollmentRecord>`
            SELECT * FROM enrollments WHERE app_name = ${appName} AND key = ${key}
          `.pipe(Effect.map(firstEnrollment))
        ),

        findSeriesApp: timed('findSeriesApp', (name: string) =>
          sql<{
            domain: string
            name: string
            provider: string | null
            series_from: string | null
            series_postal_address: string | null
          }>`
            SELECT name, domain, series_from, series_postal_address,
              (SELECT value FROM deployment_settings WHERE name = 'series_provider') AS provider
            FROM apps WHERE name = ${name}
          `.pipe(
            Effect.map((rows) =>
              Option.map(Option.fromNullishOr(rows[0]), (row) => ({
                domain: decodeDomainName(row.domain),
                name: row.name,
                provider: row.provider === 'resend' ? ('resend' as const) : null,
                series:
                  row.series_from === null || row.series_postal_address === null
                    ? null
                    : decodeSeries({
                        from: row.series_from,
                        postalAddress: row.series_postal_address
                      })
              }))
            )
          )
        ),

        insertSteps: timed('insertSteps', (steps: readonly NewStep[]) =>
          Effect.forEach(
            steps,
            (step) => sql`
              INSERT INTO enrollment_steps (
                id, enrollment_id, position, due_at, subject, state
              ) VALUES (
                ${step.id}, ${step.enrollmentId}, ${step.position}, ${step.dueAt},
                ${step.subject}, ${step.state}
              )
              ON CONFLICT DO NOTHING
            `,
            { discard: true }
          )
        ),

        isSuppressed: timed('isSuppressed', (appName: string, address: EmailAddress) =>
          sql<{ found: number }>`
            SELECT 1 AS found FROM suppressions
            WHERE app_name = ${appName} AND address = ${address}
          `.pipe(Effect.map((rows) => rows.length > 0))
        ),

        stepsOf: timed('stepsOf', (enrollmentId: string) =>
          sql<StepRecord>`
            SELECT * FROM enrollment_steps WHERE enrollment_id = ${enrollmentId}
            ORDER BY position
          `.pipe(Effect.map((rows) => rows.map(toStepRow)))
        )
      })
    })
  )
}
