import { Clock, Effect } from 'effect'

import { SendingQueries } from '../database/sending-queries'
import { RawMailStore } from '../storage/raw-mail-store'

// An upload that no draft took for this long was abandoned: the compose form
// was closed, or the upload finished after its draft was discarded.
const abandonedAfterMilliseconds = 24 * 60 * 60 * 1000

// The most uploads one run deletes. A daily run that leaves some behind gets
// them the next day.
const maxUploadsPerRun = 500

// Run by the daily Cron Trigger. The rows go first, in one statement that
// takes only uploads that are still not on a message (so a draft that takes
// one at the same moment keeps it), or whose message is gone (a discard that
// stopped halfway). Then the files of exactly those rows. A failing file
// delete only leaves a file behind, which is logged; purging the mailbox
// removes it.
export function sweepAbandonedUploads() {
  return Effect.gen(function* () {
    const queries = yield* SendingQueries
    const store = yield* RawMailStore
    const now = yield* Clock.currentTimeMillis
    const uploadedBefore = new Date(now - abandonedAfterMilliseconds)

    const keys = yield* queries.sweepUploads(
      uploadedBefore.toISOString(),
      maxUploadsPerRun
    )

    if (keys.length > 0) {
      yield* store.delete(keys).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Could not delete abandoned uploads', error)
        )
      )
    }

    return { deletedUploads: keys.length }
  })
}
