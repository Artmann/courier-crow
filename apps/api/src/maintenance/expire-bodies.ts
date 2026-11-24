import { Clock, Effect } from 'effect'

import { TransactionalQueries } from '../database/transactional-queries'
import { RawMailStore } from '../storage/raw-mail-store'
import { bodyKeys } from '../transactional/transactional-message'

// The HTML and text of what apps send are kept this long. The rows stay.
const keptForMilliseconds = 30 * 24 * 60 * 60 * 1000

// The most messages one run expires. A daily run that leaves some behind gets
// them the next day.
const maxMessagesPerRun = 500

// Run by the daily Cron Trigger. The objects go first, then the rows are
// marked. When marking fails, the next run deletes the same objects again,
// which does nothing, and marks them then. A failing delete stops the run
// before anything is marked.
export function expireTransactionalBodies() {
  return Effect.gen(function* () {
    const queries = yield* TransactionalQueries
    const store = yield* RawMailStore
    const now = yield* Clock.currentTimeMillis
    const createdBefore = new Date(now - keptForMilliseconds)

    const expiring = yield* queries.findExpiringBodies(
      createdBefore.toISOString(),
      maxMessagesPerRun
    )

    if (expiring.length > 0) {
      yield* store.delete(
        expiring.flatMap((message) => {
          const keys = bodyKeys(message.from, message.id)

          return [keys.html, keys.text]
        })
      )
      yield* queries.markBodiesExpired(
        expiring.map((message) => message.id),
        createdBefore.toISOString()
      )
    }

    return { expiredBodies: expiring.length }
  })
}
