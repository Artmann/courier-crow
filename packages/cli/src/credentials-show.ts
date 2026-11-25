import { Effect, Option } from 'effect'

import { DeployFailed } from './cloudflare/first-run'
import { readCredentials } from './environment'
import { printable } from './printable'
import { credentialsPath } from './product'
import { Terminal } from './terminal'

// crow credentials show: the deploy credentials from the local file, printed
// once, so they can be copied into the secrets of a CI. Only in a terminal,
// and only after the person types "show".

export const credentialsShowNeedsTerminalMessage =
  'bunx couriercrow credentials show prints secrets, so it runs only in a terminal.'

export function showCredentials(directory: string) {
  return Effect.gen(function* () {
    const terminal = yield* Terminal

    if (!terminal.stdinIsTerminal || !terminal.stdoutIsTerminal) {
      return yield* new DeployFailed({ message: credentialsShowNeedsTerminalMessage })
    }

    // The file only: the two variables are what this prints.
    const stored = yield* readCredentials(directory).pipe(
      Effect.mapError((error) => new DeployFailed({ message: error.message }))
    )

    if (Option.isNone(stored)) {
      return yield* new DeployFailed({
        message: `There are no deploy credentials in ${credentialsPath}. Run bunx couriercrow deploy from a terminal first.`
      })
    }

    const answer = yield* terminal.ask(
      'These are the deploy credentials: anyone who has them can change who has access to your mail. Type show to print them:'
    )

    if (answer.trim().toLowerCase() !== 'show') {
      yield* terminal.print('Nothing was printed.')

      return
    }

    yield* terminal.print(`COURIER_CROW_DEPLOY_CLIENT_ID=${printable(stored.value.clientId)}`)
    yield* terminal.print(`COURIER_CROW_DEPLOY_CLIENT_SECRET=${printable(stored.value.clientSecret)}`)
    yield* terminal.print('Store them as secrets of your CI, under these names.')
  })
}
