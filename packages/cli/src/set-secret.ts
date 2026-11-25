import { Effect, Schema } from 'effect'

import { Cloudflare, workerName } from './cloudflare/cloudflare-client'
import { maxInputCharacters, Terminal } from './terminal'
import { Wrangler } from './wrangler'

export class SetSecretRefused extends Schema.TaggedError<SetSecretRefused>()(
  'SetSecretRefused',
  { message: Schema.String }
) {}

// The secrets set-secret takes. Only the series provider's key, for now.
export const secretNames = ['RESEND_API_KEY'] as const

export type SecretName = (typeof secretNames)[number]

// Control characters, and the line and paragraph separators.
const lineBreakPattern = /[\p{Cc}\p{Zl}\p{Zp}]/u

// Stores a secret in the deployed Worker. The value comes from a hidden
// prompt, or from stdin when it is piped. It is passed to wrangler on its
// stdin and is never printed, logged or written to disk.
export function setSecret(name: SecretName) {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    const terminal = yield* Terminal
    const wrangler = yield* Wrangler

    if (!(yield* cloudflare.workerExists(workerName))) {
      return yield* new SetSecretRefused({
        message: `The Courier Crow app is not deployed yet, so it has nowhere to keep the key. Run bunx couriercrow deploy first, then run bunx couriercrow set-secret ${name} again.`
      })
    }

    const typed = terminal.stdinIsTerminal
      ? yield* terminal.askHidden(`Paste the value of ${name}. It is not shown.`)
      : yield* terminal.readInput()
    const value = typed.trim()

    if (value === '') {
      return yield* new SetSecretRefused({
        message: `No value was given, so nothing was changed. Paste the key when asked, or pipe it in: bunx couriercrow set-secret ${name} < key.txt`
      })
    }

    if (value.length > maxInputCharacters) {
      return yield* new SetSecretRefused({
        message:
          'That value is too long for an API key, so nothing was changed. Check what you pasted and try again.'
      })
    }

    if (lineBreakPattern.test(value)) {
      return yield* new SetSecretRefused({
        message:
          'The value must be one line, so nothing was changed. Check what you pasted and try again.'
      })
    }

    yield* wrangler.putSecret(name, value)
    yield* terminal.print(`${name} is set. Series can send now.`)
  })
}
