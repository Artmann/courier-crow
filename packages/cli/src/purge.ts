import type { EmailAddress } from '@couriercrow/core'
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

// The API deletes up to 10,000 messages per call. This many calls is far more
// than any mailbox needs; past it something is wrong on the other side.
const maxRounds = 1000

// Deletes an archived mailbox and all its mail. The caller has asked the
// person to type the address, and passes what was typed. The API deletes the
// mail in parts, so it is called until it says the purge is finished;
// onProgress hears the count after each part that was not the last.
export function purge(
  address: EmailAddress,
  options: {
    confirmedAddress: string
    onProgress?: (deletedMessages: number) => Effect.Effect<void>
  }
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
    let deletedMessages = 0

    for (let round = 0; round < maxRounds; round += 1) {
      const result = yield* api.purgeMailbox(address)

      deletedMessages += result.deletedMessages

      if (result.isFinished) {
        return { deletedMessages }
      }

      yield* options.onProgress?.(deletedMessages) ?? Effect.void
    }

    return yield* new MailboxApiError({
      message: `The purge of ${address} did not finish after ${maxRounds} rounds. Run purge again to go on.`
    })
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

    return yield* purge(address, {
      confirmedAddress: typed.trim(),
      onProgress: (deletedMessages) =>
        terminal.print(
          `Deleted ${deletedMessages} messages so far. Still deleting…`
        )
    })
  })
}
