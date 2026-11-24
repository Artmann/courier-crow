import { Effect, Option, Schema } from 'effect'

import { printCredentials, replaceAppToken } from './app-credentials'
import { MailboxApi, MailboxApiError } from './mailbox-api'
import { printable } from './printable'
import { Terminal } from './terminal'

export class RotateRefused extends Schema.TaggedError<RotateRefused>()(
  'RotateRefused',
  { message: Schema.String }
) {}

export const rotateNeedsTerminalMessage =
  'Rotating a secret stops the current one at once and needs to be confirmed by hand. Run it in a terminal.'

// Asks, then gives the app a new secret and prints it. The old secret stops
// working as soon as the new token is in the policy.
export function rotateAppSecret(name: string, hostname: string) {
  return Effect.gen(function* () {
    const api = yield* MailboxApi
    const terminal = yield* Terminal

    if (!terminal.stdinIsTerminal || !terminal.stdoutIsTerminal) {
      return yield* new RotateRefused({ message: rotateNeedsTerminalMessage })
    }

    const state = yield* api.currentState()

    if (Option.isNone(state)) {
      return yield* new MailboxApiError({
        message: `The mailbox app at ${hostname} did not answer. Run mailbox deploy first.`
      })
    }

    if (!state.value.apps.some((app) => app.name === name)) {
      return yield* new RotateRefused({
        message: `There is no app named ${printable(name)} in the deployed app. Add it to apps in mail.config.ts and run mailbox deploy.`
      })
    }

    const answer = yield* terminal.ask(
      `Rotate the secret of ${name}? The current secret stops working at once. (yes/no)`
    )

    if (answer.trim().toLowerCase() !== 'yes') {
      yield* terminal.print('Nothing was changed.')

      return
    }

    const credentials = yield* replaceAppToken(name, hostname, state.value.apps)

    yield* printCredentials(hostname, [credentials])
  })
}
