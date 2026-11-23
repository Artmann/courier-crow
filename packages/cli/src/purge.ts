import type { EmailAddress } from '@mailbox/core'
import { Effect, Schema } from 'effect'

import { MailboxApi, MailboxApiError } from './mailbox-api'
import { Terminal } from './terminal'

export class PurgeRefused extends Schema.TaggedError<PurgeRefused>()(
  'PurgeRefused',
  { message: Schema.String }
) {}

export const purgeNeedsTerminalMessage =
  'Purging deletes mail for good and needs to be confirmed by hand. Run it in a terminal.'

export function purgeWarning(address: EmailAddress): string {
  return `This deletes all mail in ${address} for good. It cannot be undone.`
}

// Deletes an archived mailbox and all its mail. The caller has asked the
// person to type the address, and passes what was typed.
export function purge(
  address: EmailAddress,
  options: { confirmedAddress: string }
): Effect.Effect<
  { deletedMessages: number },
  MailboxApiError | PurgeRefused,
  MailboxApi
> {
  return Effect.gen(function* () {
    if (options.confirmedAddress !== address) {
      return yield* new PurgeRefused({
        message: `Type the full address ${address} to confirm. Nothing was deleted.`
      })
    }

    const api = yield* MailboxApi

    return yield* api.purgeMailbox(address)
  })
}

// The terminal side of purge: warns, asks for the address, then purges.
export function purgeWithConfirmation(
  address: EmailAddress
): Effect.Effect<
  { deletedMessages: number },
  MailboxApiError | PurgeRefused,
  MailboxApi | Terminal
> {
  return Effect.gen(function* () {
    const terminal = yield* Terminal

    if (!terminal.stdinIsTerminal || !terminal.stdoutIsTerminal) {
      return yield* new PurgeRefused({ message: purgeNeedsTerminalMessage })
    }

    yield* terminal.print(purgeWarning(address))

    const typed = yield* terminal.ask(`Type ${address} to confirm:`)

    return yield* purge(address, { confirmedAddress: typed.trim() })
  })
}
