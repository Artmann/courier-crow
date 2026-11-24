import { Clock, Effect } from 'effect'

import { SeriesQueries } from '../database/series-queries'

// The most enrolments one daily run finishes.
const defaultLimit = 500

// Run by the daily Cron Trigger. The scheduler finishes an enrolment when it
// records its last step; when that write was lost, the enrolment would stay
// active with nothing left to send. This finishes those.
export function finishEnrollments(options: { limit?: number } = {}) {
  return Effect.gen(function* () {
    const queries = yield* SeriesQueries
    const now = new Date(yield* Clock.currentTimeMillis).toISOString()

    return {
      finished: yield* queries.finishEnrollmentsWithoutSteps(now, options.limit ?? defaultLimit)
    }
  })
}
