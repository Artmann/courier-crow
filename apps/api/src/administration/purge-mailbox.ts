import type { EmailAddress } from '@mailbox/core'
import { Effect, Option } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import type { DatabaseTimeout } from '../database/database-timeout'
import {
  DirectoryRepository,
  MailboxNotArchived,
  MailboxNotFound
} from '../database/directory-repository'
import { RawMailStore } from '../storage/raw-mail-store'
import type { StorageError } from '../storage/raw-mail-store'

// Deletes the stored mail first and the rows last. If the storage delete
// fails, every row is still there and the purge can be run again. If the row
// delete fails after the storage delete, running it again finishes the job.
// Keys are prefixed with the mailbox and a "/", so "hello@acme.dev" never
// matches "hello@acme.dev.evil.com" or "xhello@acme.dev".
export function purgeMailboxAndMail(
  address: EmailAddress
): Effect.Effect<
  { deletedMessages: number },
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

    const state = yield* directory.findMailbox(address)

    if (Option.isNone(state)) {
      return yield* Effect.fail(new MailboxNotFound({ address }))
    }

    if (state.value !== 'archived') {
      return yield* Effect.fail(new MailboxNotArchived({ address }))
    }

    yield* store.deleteByPrefix(`raw/${address}/`)
    yield* store.deleteByPrefix(`attachments/${address}/`)

    return yield* directory.purgeMailbox(address)
  })
}
