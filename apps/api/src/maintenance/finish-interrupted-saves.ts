import { Clock, Effect } from 'effect'

import { ThreadRepository } from '../database/thread-repository'

// A save that stopped after its message row (the commit point) leaves the
// message with thread_updated = 0. A retry or a duplicate delivery finishes
// it; the outcome of a send is never retried. One that is still unfinished
// this long after its time is finished here.
const unfinishedAfterMilliseconds = 60 * 60 * 1000

// The most messages one daily run finishes.
const defaultLimit = 500

// Run by the daily Cron Trigger. Writes the party rows of each message again
// from its stored row and updates its thread, so the thread moves up, the
// counts are set and the contact appears.
export function finishInterruptedSaves(options: { limit?: number } = {}) {
  return Effect.gen(function* () {
    const threads = yield* ThreadRepository
    const now = yield* Clock.currentTimeMillis
    const before = new Date(now - unfinishedAfterMilliseconds).toISOString()
    const ids = yield* threads.findInterruptedSaves(before, options.limit ?? defaultLimit)

    for (const id of ids) {
      yield* threads.finishInterruptedSave(id)
    }

    return { finishedSaves: ids.length }
  })
}
