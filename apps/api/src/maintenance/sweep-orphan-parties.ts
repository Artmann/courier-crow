import { Clock, Effect } from 'effect'

import { ContactQueries } from '../database/contact-queries'

// A save writes the party rows of a message before the message row. Rows
// whose message row is still missing this long after their time belong to a
// save that died and was never tried again.
const orphanedAfterMilliseconds = 24 * 60 * 60 * 1000

// The most rows one daily run removes.
const defaultLimit = 500

// Run by the daily Cron Trigger. The rows never counted as contacts (they
// count only once their message is saved); this keeps them from piling up.
export function sweepOrphanParties(options: { limit?: number } = {}) {
  return Effect.gen(function* () {
    const queries = yield* ContactQueries
    const now = yield* Clock.currentTimeMillis
    const before = new Date(now - orphanedAfterMilliseconds).toISOString()

    return {
      removedParties: yield* queries.removeOrphanParties(before, options.limit ?? defaultLimit)
    }
  })
}
