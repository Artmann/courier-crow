import type { AppSeriesSettings, DomainName, EmailAddress } from '@couriercrow/core'
import type { SeriesProvider } from '@couriercrow/core'
import { Context, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import type { SqlError } from 'effect/sql/SqlError'

import { timed } from './database-timeout'
import { storedAddress, storedDomain } from './stored-address'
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

// Stored addresses and domains never fail to read; see stored-address.ts.
const decodeDomainName = storedDomain
const decodeEmailAddress = storedAddress

type Failure = DatabaseTimeout | SqlError

// How often a step is put back for a reason that may pass (the provider's
// rate limit, a step that could not be prepared) before it fails.
export const maxStepAttempts = 5

// How long a series mail's unsubscribe link must keep working after the
// enrolment ended (or its last step is due).
const unsubscribeLinkLifetimeMilliseconds = 30 * 24 * 60 * 60_000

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
  createdAt: string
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
  // One conditional UPDATE: scheduled to queued. True for the one caller that
  // made the move; only that caller sends the step.
  claimStep: (id: string, queuedAt: string) => Effect.Effect<boolean, Failure>
  // At most `limit` scheduled steps of active enrolments that are due at
  // `now`, the earliest first.
  dueSteps: (now: string, limit: number) => Effect.Effect<readonly StepRow[], Failure>
  // The token of the app and address, made with `token` when there is none.
  ensureToken: (
    appName: string,
    address: EmailAddress,
    token: string,
    createdAt: string
  ) => Effect.Effect<string, Failure>
  // An active enrolment without scheduled or queued steps becomes finished.
  finishIfDone: (enrollmentId: string, endedAt: string) => Effect.Effect<void, Failure>
  // Finishes at most `limit` active enrolments that have no scheduled or
  // queued step left, oldest first. Gives how many.
  finishEnrollmentsWithoutSteps: (
    endedAt: string,
    limit: number
  ) => Effect.Effect<number, Failure>
  // Steps queued before queuedBefore become failed and uncertain: their
  // send never finished. At most `limit`, the oldest first. Gives the
  // enrolments they belong to.
  giveUpStuckSteps: (
    queuedBefore: string,
    reason: string,
    limit: number
  ) => Effect.Effect<readonly string[], Failure>
  // The outcome writes act only on the claim they belong to (queued at
  // `queuedAt`).
  markStepFailed: (
    id: string,
    reason: string,
    isOutcomeUncertain: boolean,
    queuedAt: string
  ) => Effect.Effect<void, Failure>
  markStepSent: (
    id: string,
    providerMessageId: string,
    sentAt: string,
    queuedAt: string
  ) => Effect.Effect<void, Failure>
  // Puts a claimed step back to scheduled at dueAt, only while it is still
  // this claim's and its enrolment is active. With countAttempt, one attempt
  // more, and only while it has had fewer than maxStepAttempts. True when it
  // moved.
  rescheduleStep: (step: {
    countAttempt: boolean
    dueAt: string
    id: string
    queuedAt: string
  }) => Effect.Effect<boolean, Failure>
  // Skips a claimed step, while it is still this claim's, when its enrolment
  // is no longer active (a cancel or an unsubscribe came in during the
  // send). True when it did.
  skipStepOfEndedEnrollment: (id: string, queuedAt: string) => Effect.Effect<boolean, Failure>
  // Deletes at most `limit` step rows written at or before createdBefore
  // whose enrolment has no row: a request died before its commit point.
  // Gives how many.
  deleteOrphanStepsBefore: (
    createdBefore: string,
    limit: number
  ) => Effect.Effect<number, Failure>
  // Which of these enrolment ids have a row.
  existingEnrollments: (ids: readonly string[]) => Effect.Effect<ReadonlySet<string>, Failure>
  // The last stored key under series/ the daily sweep looked at, or none.
  sweepPosition: () => Effect.Effect<Option.Option<string>, Failure>
  setSweepPosition: (key: string | null) => Effect.Effect<void, Failure>
  // Whether any enrolment exists, and the last time mail of an enrolment
  // links to the unsubscribe page: 30 days after the last enrolment ended,
  // or after the last step still to go out is due. Null when that is past.
  unsubscribePageStatus: (
    now: number
  ) => Effect.Effect<{ hasEnrollments: boolean; neededUntil: string | null }, Failure>
  // Why series are paused, and since when; none when they are not.
  seriesPause: () => Effect.Effect<Option.Option<{ reason: string; since: string }>, Failure>
  // Records why the scheduler stopped (no key, a refused key or domain, a
  // used-up quota). The first time stays while the reason stays; a new
  // reason starts it again.
  setSeriesPause: (pause: { reason: string; since: string }) => Effect.Effect<void, Failure>
  // Ends a pause, and records when it began and ended (series_last_blocked_at
  // and series_unblocked_at). False when there was none.
  clearSeriesPause: (at: string) => Effect.Effect<boolean, Failure>
  // When the last pause began and ended; none when there never was one.
  lastSeriesPause: () => Effect.Effect<
    Option.Option<{ endedAt: string; startedAt: string }>,
    Failure
  >
  // Whether a step of an active enrolment is still to go out, due or not.
  hasScheduledSteps: () => Effect.Effect<boolean, Failure>
  // reason: why, when it is not a cancel or an unsubscribe (too late).
  skipStep: (id: string, queuedAt: string, reason: string | null) => Effect.Effect<void, Failure>
  // Suppresses the address for the app's series (a suppression that is there
  // keeps its date), then its active enrolments of the app become
  // unsubscribed, then their scheduled steps skipped. Safe to run again.
  unsubscribe: (
    appName: string,
    address: EmailAddress,
    at: string
  ) => Effect.Effect<void, Failure>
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
  // The app and address of an unsubscribe token. The token is compared
  // exactly.
  findToken: (
    token: string
  ) => Effect.Effect<Option.Option<{ address: EmailAddress; appName: string }>, Failure>
  // At most `limit` enrolments that ended at or before endedBefore whose
  // bodies are still kept, oldest first.
  findExpiringEnrollments: (
    endedBefore: string,
    limit: number
  ) => Effect.Effect<readonly { domain: DomainName; id: string }[], Failure>
  // One statement per step, each an insert that keeps a row already there.
  insertSteps: (steps: readonly NewStep[]) => Effect.Effect<void, Failure>
  // One page of an app's enrolments: 50, newest first, each with the time of
  // its next scheduled step. The cursor is the one the page before gave.
  listEnrollments: (query: {
    appName: string
    cursor: string | null
    state: EnrollmentState | 'all'
  }) => Effect.Effect<
    {
      enrollments: readonly (EnrollmentRow & { nextStepAt: string | null })[]
      nextCursor: string | null
    },
    Failure
  >
  // One page of an app's suppressed addresses: 50, newest first.
  listSuppressions: (
    appName: string,
    cursor: string | null
  ) => Effect.Effect<
    {
      nextCursor: string | null
      suppressions: readonly { address: EmailAddress; createdAt: string; reason: 'unsubscribed' }[]
    },
    Failure
  >
  // Only rows still kept that ended at or before endedBefore are marked.
  markEnrollmentBodiesExpired: (
    ids: readonly string[],
    endedBefore: string
  ) => Effect.Effect<void, Failure>
  // Lets the address get the app's series again. The removal is logged with
  // who did it before the suppression goes. Nothing happens when the address
  // is not suppressed.
  removeSuppression: (
    appName: string,
    address: EmailAddress,
    removedBy: EmailAddress,
    removedAt: string
  ) => Effect.Effect<void, Failure>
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

const pageSize = 50

// D1 takes at most 100 bound values in one statement.
const maxBoundIds = 90

function encodeCursor(first: string, second: string): string {
  return btoa(JSON.stringify([first, second]))
}

const decodeCursor = Schema.decodeUnknownOption(Schema.Tuple([Schema.String, Schema.String]))

// A cursor this did not make starts from the top.
function readCursor(cursor: string | null): Option.Option<readonly [string, string]> {
  if (cursor === null) {
    return Option.none()
  }

  try {
    return decodeCursor(JSON.parse(atob(cursor)))
  } catch {
    return Option.none()
  }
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

      // The enrolment of the step in enrollment_steps is still active.
      const activeEnrollment = sql`EXISTS (
        SELECT 1 FROM enrollments
        WHERE enrollments.id = enrollment_steps.enrollment_id AND enrollments.state = 'active'
      )`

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

        claimStep: timed('claimStep', (id: string, queuedAt: string) =>
          sql<{ id: string }>`
            UPDATE enrollment_steps SET state = 'queued', queued_at = ${queuedAt}
            WHERE id = ${id} AND state = 'scheduled'
            RETURNING id
          `.pipe(Effect.map((rows) => rows.length > 0))
        ),

        dueSteps: timed('dueSteps', (now: string, limit: number) =>
          sql<StepRecord>`
            SELECT enrollment_steps.* FROM enrollment_steps
            JOIN enrollments ON enrollments.id = enrollment_steps.enrollment_id
            WHERE enrollment_steps.state = 'scheduled'
              AND enrollment_steps.due_at <= ${now}
              AND enrollments.state = 'active'
              -- Steps go out in order: one waits while an earlier step of
              -- its enrolment is still to go out. So a run has at most one
              -- step of each enrolment.
              AND NOT EXISTS (
                SELECT 1 FROM enrollment_steps AS earlier
                WHERE earlier.enrollment_id = enrollment_steps.enrollment_id
                  AND earlier.position < enrollment_steps.position
                  AND earlier.state IN ('queued', 'scheduled')
              )
            ORDER BY enrollment_steps.due_at, enrollment_steps.position, enrollment_steps.id
            LIMIT ${limit}
          `.pipe(Effect.map((rows) => rows.map(toStepRow)))
        ),

        ensureToken: timed(
          'ensureToken',
          (appName: string, address: EmailAddress, token: string, createdAt: string) =>
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO unsubscribe_tokens (token, app_name, address, created_at)
                VALUES (${token}, ${appName}, ${address}, ${createdAt})
                ON CONFLICT DO NOTHING
              `
              const rows = yield* sql<{ token: string }>`
                SELECT token FROM unsubscribe_tokens
                WHERE app_name = ${appName} AND address = ${address}
              `

              return rows[0]?.token ?? token
            })
        ),

        finishIfDone: timed('finishIfDone', (enrollmentId: string, endedAt: string) =>
          sql`
            UPDATE enrollments SET state = 'finished', ended_at = ${endedAt}
            WHERE id = ${enrollmentId} AND state = 'active'
              AND NOT EXISTS (
                SELECT 1 FROM enrollment_steps
                WHERE enrollment_id = ${enrollmentId} AND state IN ('queued', 'scheduled')
              )
          `.pipe(Effect.asVoid)
        ),

        finishEnrollmentsWithoutSteps: timed(
          'finishEnrollmentsWithoutSteps',
          (endedAt: string, limit: number) => {
            const nothingLeft = sql`NOT EXISTS (
              SELECT 1 FROM enrollment_steps
              WHERE enrollment_steps.enrollment_id = enrollments.id
                AND enrollment_steps.state IN ('queued', 'scheduled')
            )`

            return sql<{ id: string }>`
              UPDATE enrollments SET state = 'finished', ended_at = ${endedAt}
              WHERE id IN (
                SELECT id FROM enrollments
                WHERE state = 'active' AND ${nothingLeft}
                ORDER BY created_at, id
                LIMIT ${limit}
              )
                AND state = 'active' AND ${nothingLeft}
              RETURNING id
            `.pipe(Effect.map((rows) => rows.length))
          }
        ),

        giveUpStuckSteps: timed(
          'giveUpStuckSteps',
          (queuedBefore: string, reason: string, limit: number) =>
            sql<{ enrollment_id: string }>`
              UPDATE enrollment_steps
              SET state = 'failed', outcome_uncertain = 1, failure_reason = ${reason}
              -- Strictly before, like readStep: stuck once queued for more
              -- than 5 minutes.
              WHERE id IN (
                SELECT id FROM enrollment_steps
                WHERE state = 'queued' AND queued_at < ${queuedBefore}
                ORDER BY queued_at, id
                LIMIT ${limit}
              )
                AND state = 'queued' AND queued_at < ${queuedBefore}
              RETURNING enrollment_id
            `.pipe(Effect.map((rows) => [...new Set(rows.map((row) => row.enrollment_id))]))
        ),

        markStepFailed: timed(
          'markStepFailed',
          (id: string, reason: string, isOutcomeUncertain: boolean, queuedAt: string) =>
            sql`
              UPDATE enrollment_steps
              SET state = 'failed', failure_reason = ${reason},
                outcome_uncertain = ${isOutcomeUncertain ? 1 : 0}
              WHERE id = ${id} AND state = 'queued' AND queued_at = ${queuedAt}
            `.pipe(Effect.asVoid)
        ),

        markStepSent: timed(
          'markStepSent',
          (id: string, providerMessageId: string, sentAt: string, queuedAt: string) =>
            sql`
              UPDATE enrollment_steps
              SET state = 'sent', provider_message_id = ${providerMessageId},
                sent_at = ${sentAt}
              WHERE id = ${id} AND state = 'queued' AND queued_at = ${queuedAt}
            `.pipe(Effect.asVoid)
        ),

        rescheduleStep: timed(
          'rescheduleStep',
          (step: { countAttempt: boolean; dueAt: string; id: string; queuedAt: string }) =>
            (step.countAttempt
              ? sql<{ id: string }>`
                  UPDATE enrollment_steps
                  SET state = 'scheduled', due_at = ${step.dueAt}, queued_at = NULL,
                    attempts = attempts + 1
                  WHERE id = ${step.id} AND state = 'queued' AND queued_at = ${step.queuedAt}
                    AND attempts < ${maxStepAttempts}
                    AND ${activeEnrollment}
                  RETURNING id
                `
              : sql<{ id: string }>`
                  UPDATE enrollment_steps
                  SET state = 'scheduled', due_at = ${step.dueAt}, queued_at = NULL
                  WHERE id = ${step.id} AND state = 'queued' AND queued_at = ${step.queuedAt}
                    AND ${activeEnrollment}
                  RETURNING id
                `
            ).pipe(Effect.map((rows) => rows.length > 0))
        ),

        skipStepOfEndedEnrollment: timed(
          'skipStepOfEndedEnrollment',
          (id: string, queuedAt: string) =>
            sql<{ id: string }>`
              UPDATE enrollment_steps SET state = 'skipped'
              WHERE id = ${id} AND state = 'queued' AND queued_at = ${queuedAt}
                AND NOT ${activeEnrollment}
              RETURNING id
            `.pipe(Effect.map((rows) => rows.length > 0))
        ),

        deleteOrphanStepsBefore: timed(
          'deleteOrphanStepsBefore',
          (createdBefore: string, limit: number) =>
            sql<{ id: string }>`
              DELETE FROM enrollment_steps WHERE id IN (
                SELECT id FROM enrollment_steps
                WHERE created_at <= ${createdBefore}
                  AND NOT EXISTS (
                    SELECT 1 FROM enrollments WHERE enrollments.id = enrollment_steps.enrollment_id
                  )
                LIMIT ${limit}
              )
              RETURNING id
            `.pipe(Effect.map((rows) => rows.length))
        ),

        existingEnrollments: timed('existingEnrollments', (ids: readonly string[]) =>
          Effect.gen(function* () {
            const found = new Set<string>()

            for (let start = 0; start < ids.length; start += maxBoundIds) {
              const rows = yield* sql<{ id: string }>`
                SELECT id FROM enrollments
                WHERE ${sql.in('id', ids.slice(start, start + maxBoundIds))}
              `

              for (const row of rows) {
                found.add(row.id)
              }
            }

            return found
          })
        ),

        setSweepPosition: timed('setSweepPosition', (key: string | null) =>
          (key === null
            ? sql`DELETE FROM deployment_settings WHERE name = 'series_sweep_after'`
            : sql`
                INSERT INTO deployment_settings (name, value) VALUES ('series_sweep_after', ${key})
                ON CONFLICT (name) DO UPDATE SET value = excluded.value
              `
          ).pipe(Effect.asVoid)
        ),

        sweepPosition: timed('sweepPosition', () =>
          sql<{ value: string }>`
            SELECT value FROM deployment_settings WHERE name = 'series_sweep_after'
          `.pipe(Effect.map((rows) => Option.fromNullishOr(rows[0]?.value)))
        ),

        unsubscribePageStatus: timed('unsubscribePageStatus', (now: number) =>
          sql<{ has_enrollments: number; last_due: string | null; last_ended: string | null }>`
            SELECT
              EXISTS (SELECT 1 FROM enrollments) AS has_enrollments,
              (SELECT MAX(ended_at) FROM enrollments WHERE ended_at IS NOT NULL) AS last_ended,
              (
                SELECT MAX(enrollment_steps.due_at) FROM enrollment_steps
                JOIN enrollments ON enrollments.id = enrollment_steps.enrollment_id
                WHERE enrollments.state = 'active'
                  AND enrollment_steps.state IN ('queued', 'scheduled')
              ) AS last_due
          `.pipe(
            Effect.map((rows) => {
              const row = rows[0]
              const last = Math.max(
                row?.last_ended === null || row?.last_ended === undefined ? 0 : Date.parse(row.last_ended),
                row?.last_due === null || row?.last_due === undefined ? 0 : Date.parse(row.last_due)
              )
              const until = last + unsubscribeLinkLifetimeMilliseconds

              return {
                hasEnrollments: row?.has_enrollments === 1,
                neededUntil: last > 0 && until > now ? new Date(until).toISOString() : null
              }
            })
          )
        ),

        seriesPause: timed('seriesPause', () =>
          sql<{ name: string; value: string }>`
            SELECT name, value FROM deployment_settings
            WHERE name IN ('series_blocked_reason', 'series_blocked_at')
          `.pipe(
            Effect.map((rows) => {
              const reason = rows.find((row) => row.name === 'series_blocked_reason')?.value
              const since = rows.find((row) => row.name === 'series_blocked_at')?.value

              return reason === undefined || since === undefined
                ? Option.none()
                : Option.some({ reason, since })
            })
          )
        ),

        setSeriesPause: timed('setSeriesPause', (pause: { reason: string; since: string }) =>
          Effect.gen(function* () {
            // The first time it stopped for this reason is kept; a new
            // reason starts the time again. The time is written before the
            // reason, so a failure in between leaves the old reason, and the
            // next pause with the new one writes the time again.
            yield* sql`
              INSERT INTO deployment_settings (name, value)
              VALUES ('series_blocked_at', ${pause.since})
              ON CONFLICT (name) DO UPDATE SET value = excluded.value
              WHERE (
                SELECT value FROM deployment_settings WHERE name = 'series_blocked_reason'
              ) IS NOT ${pause.reason}
            `
            yield* sql`
              INSERT INTO deployment_settings (name, value)
              VALUES ('series_blocked_reason', ${pause.reason})
              ON CONFLICT (name) DO UPDATE SET value = excluded.value
            `
          })
        ),

        // The start and end of the pause are written, in one statement, after
        // the pause rows go. If that write fails, steps due during the pause
        // may be skipped as too late; the pause itself has ended either way.
        clearSeriesPause: timed('clearSeriesPause', (at: string) =>
          Effect.gen(function* () {
            const cleared = yield* sql<{ name: string; value: string }>`
              DELETE FROM deployment_settings
              WHERE name IN ('series_blocked_reason', 'series_blocked_at')
              RETURNING name, value
            `

            if (cleared.length === 0) {
              return false
            }

            const startedAt =
              cleared.find((row) => row.name === 'series_blocked_at')?.value ?? at

            yield* sql`
              INSERT INTO deployment_settings (name, value)
              VALUES ('series_last_blocked_at', ${startedAt}), ('series_unblocked_at', ${at})
              ON CONFLICT (name) DO UPDATE SET value = excluded.value
            `

            return true
          })
        ),

        hasScheduledSteps: timed('hasScheduledSteps', () =>
          sql<{ found: number }>`
            SELECT EXISTS (
              SELECT 1 FROM enrollment_steps
              JOIN enrollments ON enrollments.id = enrollment_steps.enrollment_id
              WHERE enrollments.state = 'active' AND enrollment_steps.state = 'scheduled'
            ) AS found
          `.pipe(Effect.map((rows) => rows[0]?.found === 1))
        ),

        lastSeriesPause: timed('lastSeriesPause', () =>
          sql<{ name: string; value: string }>`
            SELECT name, value FROM deployment_settings
            WHERE name IN ('series_last_blocked_at', 'series_unblocked_at')
          `.pipe(
            Effect.map((rows) => {
              const startedAt = rows.find((row) => row.name === 'series_last_blocked_at')?.value
              const endedAt = rows.find((row) => row.name === 'series_unblocked_at')?.value

              return startedAt === undefined || endedAt === undefined
                ? Option.none()
                : Option.some({ endedAt, startedAt })
            })
          )
        ),

        skipStep: timed('skipStep', (id: string, queuedAt: string, reason: string | null) =>
          sql`
            UPDATE enrollment_steps SET state = 'skipped', failure_reason = ${reason}
            WHERE id = ${id} AND state = 'queued' AND queued_at = ${queuedAt}
          `.pipe(Effect.asVoid)
        ),

        unsubscribe: timed('unsubscribe', (appName: string, address: EmailAddress, at: string) =>
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO suppressions (app_name, address, reason, created_at)
              VALUES (${appName}, ${address}, 'unsubscribed', ${at})
              ON CONFLICT DO NOTHING
            `
            yield* sql`
              UPDATE enrollments SET state = 'unsubscribed', ended_at = ${at}
              WHERE app_name = ${appName} AND to_address = ${address} AND state = 'active'
            `
            yield* sql`
              UPDATE enrollment_steps SET state = 'skipped'
              WHERE state = 'scheduled' AND enrollment_id IN (
                SELECT id FROM enrollments
                WHERE app_name = ${appName} AND to_address = ${address} AND state != 'active'
              )
            `
          })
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
                // Stored values are read as they were stored; they were
                // checked when deploy wrote them.
                series:
                  row.series_from === null || row.series_postal_address === null
                    ? null
                    : {
                        from: decodeEmailAddress(row.series_from),
                        postalAddress: row.series_postal_address
                      }
              }))
            )
          )
        ),

        findToken: timed('findToken', (token: string) =>
          sql<{ address: string; app_name: string }>`
            SELECT app_name, address FROM unsubscribe_tokens WHERE token = ${token}
          `.pipe(
            Effect.map((rows) =>
              Option.map(Option.fromNullishOr(rows[0]), (row) => ({
                address: decodeEmailAddress(row.address),
                appName: row.app_name
              }))
            )
          )
        ),

        findExpiringEnrollments: timed(
          'findExpiringEnrollments',
          (endedBefore: string, limit: number) =>
            sql<{ domain: string; id: string }>`
              SELECT id, domain FROM enrollments
              WHERE body_expired = 0 AND ended_at IS NOT NULL AND ended_at <= ${endedBefore}
              ORDER BY ended_at, id
              LIMIT ${limit}
            `.pipe(
              Effect.map((rows) =>
                rows.map((row) => ({ domain: decodeDomainName(row.domain), id: row.id }))
              )
            )
        ),

        listEnrollments: timed(
          'listEnrollments',
          (query: { appName: string; cursor: string | null; state: EnrollmentState | 'all' }) =>
            Effect.gen(function* () {
              const conditions = [sql`app_name = ${query.appName}`]

              if (query.state !== 'all') {
                conditions.push(sql`state = ${query.state}`)
              }

              const cursor = readCursor(query.cursor)

              if (Option.isSome(cursor)) {
                const [createdAt, id] = cursor.value

                conditions.push(sql`(
                  created_at < ${createdAt}
                  OR (created_at = ${createdAt} AND id > ${id})
                )`)
              }

              const rows = yield* sql<EnrollmentRecord & { next_step_at: string | null }>`
                SELECT enrollments.*, (
                  SELECT MIN(due_at) FROM enrollment_steps
                  WHERE enrollment_id = enrollments.id AND state = 'scheduled'
                ) AS next_step_at
                FROM enrollments
                WHERE ${sql.and(conditions)}
                ORDER BY created_at DESC, id ASC
                LIMIT ${pageSize + 1}
              `
              const page = rows.slice(0, pageSize)
              const last = page.at(-1)

              return {
                enrollments: page.map((row) => ({
                  ...toEnrollmentRow(row),
                  nextStepAt: row.next_step_at
                })),
                nextCursor:
                  rows.length > pageSize && last !== undefined
                    ? encodeCursor(last.created_at, last.id)
                    : null
              }
            })
        ),

        listSuppressions: timed('listSuppressions', (appName: string, cursor: string | null) =>
          Effect.gen(function* () {
            const conditions = [sql`app_name = ${appName}`]
            const after = readCursor(cursor)

            if (Option.isSome(after)) {
              const [createdAt, address] = after.value

              conditions.push(sql`(
                created_at < ${createdAt}
                OR (created_at = ${createdAt} AND address > ${address})
              )`)
            }

            const rows = yield* sql<{ address: string; created_at: string }>`
              SELECT address, created_at FROM suppressions
              WHERE ${sql.and(conditions)}
              ORDER BY created_at DESC, address ASC
              LIMIT ${pageSize + 1}
            `
            const page = rows.slice(0, pageSize)
            const last = page.at(-1)

            return {
              nextCursor:
                rows.length > pageSize && last !== undefined
                  ? encodeCursor(last.created_at, last.address)
                  : null,
              suppressions: page.map((row) => ({
                address: decodeEmailAddress(row.address),
                createdAt: row.created_at,
                reason: 'unsubscribed' as const
              }))
            }
          })
        ),

        markEnrollmentBodiesExpired: timed(
          'markEnrollmentBodiesExpired',
          (ids: readonly string[], endedBefore: string) =>
            Effect.forEach(
              Array.from({ length: Math.ceil(ids.length / maxBoundIds) }, (unused, index) =>
                ids.slice(index * maxBoundIds, (index + 1) * maxBoundIds)
              ),
              (chunk) => sql`
                UPDATE enrollments SET body_expired = 1
                WHERE ${sql.in('id', chunk)}
                  AND body_expired = 0
                  AND ended_at IS NOT NULL
                  AND ended_at <= ${endedBefore}
              `,
              { discard: true }
            )
        ),

        removeSuppression: timed(
          'removeSuppression',
          (appName: string, address: EmailAddress, removedBy: EmailAddress, removedAt: string) =>
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO suppression_removals (id, app_name, address, removed_by, removed_at)
                SELECT ${crypto.randomUUID()}, ${appName}, ${address}, ${removedBy}, ${removedAt}
                WHERE EXISTS (
                  SELECT 1 FROM suppressions WHERE app_name = ${appName} AND address = ${address}
                )
              `
              yield* sql`
                DELETE FROM suppressions WHERE app_name = ${appName} AND address = ${address}
              `
            })
        ),

        insertSteps: timed('insertSteps', (steps: readonly NewStep[]) =>
          Effect.forEach(
            steps,
            (step) => sql`
              INSERT INTO enrollment_steps (
                id, enrollment_id, position, due_at, subject, state, created_at
              ) VALUES (
                ${step.id}, ${step.enrollmentId}, ${step.position}, ${step.dueAt},
                ${step.subject}, ${step.state}, ${step.createdAt}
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
