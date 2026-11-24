import { Clock, Effect } from 'effect'

import { ThreadRepository } from '../database/thread-repository'
import { dailyQuerySlices } from './daily-budget'

// A save that stopped after its message row (the commit point) leaves the
// message with thread_updated = 0. A retry or a duplicate delivery finishes
// it; the outcome of a send is never retried. One that is still unfinished
// this long after its time is finished here.
const unfinishedAfterMilliseconds = 60 * 60 * 1000

// Finishing one message runs 7 statements: it reads the message row, writes
// its party rows (an upsert and a delete) and runs the 4 statements of the
// thread update. Finding the messages is 1 more.
const statementsPerMessage = 7

// The most messages one daily run finishes: what fits in the job's slice of
// the run's queries (105). The rest wait for the next day.
const defaultLimit = Math.floor(
  (dailyQuerySlices.finishInterruptedSaves - 1) / statementsPerMessage
)

// Run by the daily Cron Trigger. Writes the party rows of each message again
// from its stored row and updates its thread, so the thread moves up, the
// counts are set and the contact appears. A message that fails is logged and
// left for the next day; the ones after it are still finished.
export function finishInterruptedSaves(options: { limit?: number } = {}) {
  return Effect.gen(function* () {
    const threads = yield* ThreadRepository
    const now = yield* Clock.currentTimeMillis
    const before = new Date(now - unfinishedAfterMilliseconds).toISOString()
    const ids = yield* threads.findInterruptedSaves(before, options.limit ?? defaultLimit)
    let failedSaves = 0

    for (const id of ids) {
      yield* threads.finishInterruptedSave(id).pipe(
        Effect.catchCause((cause) => {
          failedSaves += 1

          return Effect.logWarning(
            'The save of a message could not be finished. It is tried again tomorrow.',
            { cause, id }
          )
        })
      )
    }

    return { failedSaves, finishedSaves: ids.length - failedSaves }
  })
}
