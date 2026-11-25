import type { EmailAddress } from '@couriercrow/core'
import { Effect } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import type { DatabaseTimeout } from '../database/database-timeout'
import {
  DirectoryRepository,
  MailboxNotArchived,
  MailboxNotFound
} from '../database/directory-repository'
import { RawMailStore } from '../storage/raw-mail-store'
import type { StorageError } from '../storage/raw-mail-store'

// How many chunks of at most 500 rows one call deletes before it answers
// (attachments, party rows, contact notes and snippets go before the
// messages). A larger mailbox takes more calls, and the CLI makes them until
// the purge is finished. A chunk is at most 6 statements, so a call stays at
// about 125, well within D1's queries per invocation.
const defaultMaxStatements = 20

// How many stored objects of one prefix one call deletes.
const maxObjectsPerPrefix = 1000

// In order: the mailbox is marked purging (from then on it is never restored
// and receives nothing), the stored mail is deleted, then the rows in chunks,
// the mailbox row last. Whatever step fails, the mailbox is still there,
// purging, and running the purge again goes on where it stopped.
// Keys are prefixed with the mailbox and a "/", so "hello@acme.dev" never
// matches "hello@acme.dev.evil.com" or "xhello@acme.dev".
export function purgeMailboxAndMail(
  address: EmailAddress,
  options: { maxStatements?: number } = {}
): Effect.Effect<
  { deletedMessages: number; isFinished: boolean },
  | DatabaseTimeout
  | MailboxNotArchived
  | MailboxNotFound
  | SqlError
  | StorageError,
  DirectoryRepository | RawMailStore
> {
  return Effect.gen(function* () {
    const directory = yield* DirectoryRepository
    const store = yield* RawMailStore
    const maxStatements = options.maxStatements ?? defaultMaxStatements

    yield* directory.startPurge(address)

    // At most 1000 objects per prefix per call. While objects are left, the
    // call ends unfinished and the rows wait: the CLI calls again.
    const raw = yield* store.deleteByPrefix(`raw/${address}/`, maxObjectsPerPrefix)
    const attachments = yield* store.deleteByPrefix(
      `attachments/${address}/`,
      maxObjectsPerPrefix
    )

    if (!raw.isDone || !attachments.isDone) {
      return { deletedMessages: 0, isFinished: false }
    }

    let deletedMessages = 0

    for (let statement = 0; statement < maxStatements; statement += 1) {
      const chunk = yield* directory.purgeChunk(address)

      deletedMessages += chunk.deletedMessages

      if (chunk.isEmpty) {
        yield* directory.finishPurge(address)

        return { deletedMessages, isFinished: true }
      }
    }

    return { deletedMessages, isFinished: false }
  })
}
