import { Schema } from 'effect'
import { HttpApiEndpoint, HttpApiGroup } from 'effect/http-api'

import {
  Forbidden,
  NotFound,
  NotSignedIn,
  PayloadTooLarge,
  SomethingWentWrong,
  Unprocessable
} from '../http-errors'

const errors = [
  NotSignedIn,
  Forbidden,
  NotFound,
  PayloadTooLarge,
  Unprocessable,
  SomethingWentWrong
]

export const EnrollmentStateSchema = Schema.Literals([
  'active',
  'cancelled',
  'finished',
  'unsubscribed'
])

export const StepStateSchema = Schema.Literals([
  'failed',
  'queued',
  'scheduled',
  'sent',
  'skipped'
])

// One mail of an enrolment. A step that has been queued for more than 5
// minutes shows as failed and uncertain: its send never finished, and it is
// not sent again. notice says what happened to a failed step.
export const EnrollmentStep = Schema.Struct({
  dueAt: Schema.String,
  failureReason: Schema.NullOr(Schema.String),
  isOutcomeUncertain: Schema.Boolean,
  notice: Schema.NullOr(Schema.String),
  position: Schema.Number,
  sentAt: Schema.NullOr(Schema.String),
  state: StepStateSchema,
  subject: Schema.String
})

export const Enrollment = Schema.Struct({
  createdAt: Schema.String,
  id: Schema.String,
  key: Schema.String,
  series: Schema.String,
  state: EnrollmentStateSchema,
  steps: Schema.Array(EnrollmentStep),
  to: Schema.String
})

// key and series are optional here so a missing one gets its own message.
// More than 100 steps is not read at all; up to 100 get the limit's message.
const EnrollBody = Schema.Struct({
  key: Schema.optional(Schema.String),
  series: Schema.optional(Schema.String),
  steps: Schema.Array(
    Schema.Struct({
      after: Schema.String,
      html: Schema.String,
      subject: Schema.String,
      text: Schema.String
    })
  ).pipe(Schema.check(Schema.isMaxLength(100))),
  to: Schema.String
})

// For apps declared in mail.config.ts with series, calling with their
// service token. An app sees only its own enrolments.
export class SeriesApi extends HttpApiGroup.make('series').add(
  HttpApiEndpoint.post('enroll', '/api/series/enrollments', {
    error: errors,
    payload: EnrollBody,
    success: Enrollment
  }),

  HttpApiEndpoint.get('getEnrollment', '/api/series/enrollments/:key', {
    error: errors,
    params: { key: Schema.String },
    success: Enrollment
  }),

  HttpApiEndpoint.delete('cancelEnrollment', '/api/series/enrollments/:key', {
    error: errors,
    params: { key: Schema.String },
    success: Enrollment
  })
) {}
