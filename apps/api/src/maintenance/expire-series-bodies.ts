import { Clock, Effect } from 'effect'

import { SeriesQueries } from '../database/series-queries'
import { enrollmentBodyPrefix } from '../series/enrollment'
import { RawMailStore } from '../storage/raw-mail-store'

// The bodies of a finished, cancelled or unsubscribed enrolment are kept
// this long after it ended. The rows stay.
const keptForMilliseconds = 30 * 24 * 60 * 60 * 1000

// The most enrolments one run expires. A daily run that leaves some behind
// gets them the next day.
const maxEnrollmentsPerRun = 200

// An enrolment has at most 20 objects (10 steps, HTML and text).
const objectsPerEnrollment = 100

// Run by the daily Cron Trigger. The objects go first, then the rows are
// marked. When marking fails, the next run deletes the same prefixes again,
// which does nothing, and marks them then.
export function expireSeriesBodies() {
  return Effect.gen(function* () {
    const queries = yield* SeriesQueries
    const store = yield* RawMailStore
    const now = yield* Clock.currentTimeMillis
    const endedBefore = new Date(now - keptForMilliseconds).toISOString()
    const expiring = yield* queries.findExpiringEnrollments(endedBefore, maxEnrollmentsPerRun)
    const done: string[] = []

    for (const enrollment of expiring) {
      const result = yield* store.deleteByPrefix(
        enrollmentBodyPrefix(enrollment.domain, enrollment.id),
        objectsPerEnrollment
      )

      if (result.isDone) {
        done.push(enrollment.id)
      }
    }

    if (done.length > 0) {
      yield* queries.markEnrollmentBodiesExpired(done, endedBefore)
    }

    return { expiredEnrollments: done.length }
  })
}
