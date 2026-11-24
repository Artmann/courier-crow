import { Clock, Effect, Option } from 'effect'

import { SeriesQueries } from '../database/series-queries'
import { RawMailStore } from '../storage/raw-mail-store'

// An enrolment writes its bodies and its steps before its row, which is the
// commit point. A request that died in between leaves them behind, invisible.
// They are removed once they are this old, so a request still running is
// never touched.
const leftOverAfterMilliseconds = 24 * 60 * 60_000

// The most step rows and stored files one daily run looks at.
const maxStepsPerRun = 500
const maxFilesPerRun = 1000

// series/<domain>/<enrolment id>/<position>.html
function enrollmentIdOf(key: string): string | undefined {
  return key.split('/')[2]
}

// Run by the daily Cron Trigger. The stored files are looked at a page at a
// time, from where the last run stopped, so every file is reached in the end.
export function sweepSeriesOrphans() {
  return Effect.gen(function* () {
    const queries = yield* SeriesQueries
    const store = yield* RawMailStore
    const now = yield* Clock.currentTimeMillis
    const cutoff = now - leftOverAfterMilliseconds

    const steps = yield* queries.deleteOrphanStepsBefore(
      new Date(cutoff).toISOString(),
      maxStepsPerRun
    )

    const after = Option.getOrNull(yield* queries.sweepPosition())
    const page = yield* store.list('series/', after, maxFilesPerRun)
    const ids = [
      ...new Set(page.objects.flatMap((object) => {
        const id = enrollmentIdOf(object.key)

        return id === undefined ? [] : [id]
      }))
    ]
    const existing = yield* queries.existingEnrollments(ids)
    const leftOver = page.objects
      .filter((object) => {
        const id = enrollmentIdOf(object.key)

        return id !== undefined && !existing.has(id) && object.uploadedAt <= cutoff
      })
      .map((object) => object.key)

    if (leftOver.length > 0) {
      yield* store.delete(leftOver)
    }

    yield* queries.setSweepPosition(
      page.isTruncated ? (page.objects.at(-1)?.key ?? null) : null
    )

    return { bodies: leftOver.length, steps }
  })
}
