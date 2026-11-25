// The daily Cron Trigger runs every job in this folder in one Worker
// invocation, so they share D1's queries per invocation
// (queriesPerInvocation in @couriercrow/core). Each job has a slice of it and
// does at most what fits in its slice; what is left waits for the next day.
// The slices add up to queriesPerInvocation at most.
//
// Most jobs run a fixed number of statements whatever they find: one
// statement that takes a bounded number of rows, or a bounded list of ids in
// chunks of 90. Their slices have room to spare. The repair of interrupted
// saves runs statements for every message, so its limit is worked out from
// its slice (finish-interrupted-saves.ts).
export const dailyQuerySlices = {
  // 1 statement, then 1 per 90 ended enrolments: at most 4.
  expireSeriesBodies: 10,
  // 1 statement, then 1 per 90 expired messages: at most 7.
  expireTransactionalBodies: 10,
  // 1 statement.
  finishEnrollments: 5,
  // 1 statement, then 7 per message.
  finishInterruptedSaves: 740,
  // 1 statement.
  sweepAbandonedUploads: 5,
  // 1 statement.
  sweepOrphanParties: 5,
  // 3 statements, and 1 per 90 enrolments named by a page of stored files:
  // at most 15.
  sweepSeriesOrphans: 25
} as const
