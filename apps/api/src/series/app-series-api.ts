import { Schema } from 'effect'
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api'

import { Forbidden, NotFound, NotSignedIn, SomethingWentWrong } from '../http-errors'
import { Enrollment, EnrollmentStateSchema, EnrollmentStep } from './series-api'

const errors = [NotSignedIn, Forbidden, NotFound, SomethingWentWrong]

const EnrollmentEntry = Schema.Struct({
  createdAt: Schema.String,
  id: Schema.String,
  key: Schema.String,
  // When the next scheduled step goes out; null when none is left.
  nextStepAt: Schema.NullOr(Schema.String),
  series: Schema.String,
  state: EnrollmentStateSchema,
  to: Schema.String
})

// One enrolment with what each step sends. html and text are null once the
// bodies are no longer kept (30 days after the enrolment ended).
const EnrollmentDetails = Schema.Struct({
  ...Enrollment.fields,
  isBodyExpired: Schema.Boolean,
  steps: Schema.Array(
    Schema.Struct({
      ...EnrollmentStep.fields,
      html: Schema.NullOr(Schema.String),
      text: Schema.NullOr(Schema.String)
    })
  )
})

const Suppression = Schema.Struct({
  address: Schema.String,
  createdAt: Schema.String,
  reason: Schema.Literal('unsubscribed')
})

// The series of an app, for the people listed as its viewers.
export class AppSeriesApi extends HttpApiGroup.make('appSeries').add(
  // 50 per page, newest first.
  HttpApiEndpoint.get('listEnrollments', '/api/apps/:name/enrollments', {
    error: errors,
    params: { name: Schema.String },
    query: {
      cursor: Schema.optional(Schema.String),
      state: Schema.optional(
        Schema.Literals(['active', 'all', 'cancelled', 'finished', 'unsubscribed'])
      )
    },
    success: Schema.Struct({
      enrollments: Schema.Array(EnrollmentEntry),
      nextCursor: Schema.NullOr(Schema.String),
      // Set while the scheduler is stopped because of the provider account
      // (no key, a refused key or domain). Nothing is lost meanwhile.
      pause: Schema.NullOr(Schema.Struct({ reason: Schema.String, since: Schema.String }))
    })
  }),

  HttpApiEndpoint.get('enrollmentDetails', '/api/apps/:name/enrollments/:id', {
    error: errors,
    params: { id: Schema.String, name: Schema.String },
    success: EnrollmentDetails
  }),

  // 50 per page, newest first.
  HttpApiEndpoint.get('listSuppressions', '/api/apps/:name/suppressions', {
    error: errors,
    params: { name: Schema.String },
    query: { cursor: Schema.optional(Schema.String) },
    success: Schema.Struct({
      nextCursor: Schema.NullOr(Schema.String),
      suppressions: Schema.Array(Suppression)
    })
  }),

  // Lets the address get the app's series again. Logged with who did it.
  HttpApiEndpoint.delete('removeSuppression', '/api/apps/:name/suppressions/:address', {
    error: errors,
    params: { address: Schema.String, name: Schema.String },
    success: HttpApiSchema.NoContent
  })
) {}
