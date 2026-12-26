import { Clock, Effect } from 'effect'

import { DeliveryProblemQueries } from '../database/delivery-problem-queries'

// A problem can be stored just before its message is saved as sent. One that
// still has no message after this long belongs to mail another program sent
// from the domain, or to mail that was purged.
const unmatchedAfterMilliseconds = 24 * 60 * 60 * 1000

// The most rows one daily run removes.
const limit = 500

// Run by the daily Cron Trigger.
export function sweepDeliveryProblems() {
  return Effect.gen(function* () {
    const queries = yield* DeliveryProblemQueries
    const now = yield* Clock.currentTimeMillis
    const before = new Date(now - unmatchedAfterMilliseconds).toISOString()

    return { removedProblems: yield* queries.removeUnmatched(before, limit) }
  })
}
