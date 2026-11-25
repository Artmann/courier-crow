import { dirname, resolve } from 'node:path'

import { ConfigError, validateMailConfig } from '@couriercrow/core'
import type { MailConfig } from '@couriercrow/core'
import { Effect } from 'effect'

export const defaultConfigPath = './mail.config.ts'

// Bun runs TypeScript directly, so the config is imported as it is.
export function loadConfig(
  path: string = defaultConfigPath
): Effect.Effect<MailConfig, ConfigError> {
  return Effect.gen(function* () {
    const file = resolve(path)
    const exists = yield* Effect.promise(() => Bun.file(file).exists())

    if (!exists) {
      return yield* new ConfigError({
        message: `No mail.config.ts found in ${dirname(file)}. Create one that default-exports defineMail({ ... }).`
      })
    }

    const loaded: unknown = yield* Effect.tryPromise({
      try: () => import(file),
      catch: (cause) =>
        new ConfigError({
          message: `Could not load ${file}: ${
            cause instanceof Error ? cause.message : String(cause)
          }. Fix the error and try again.`
        })
    })

    const exported =
      typeof loaded === 'object' && loaded !== null && 'default' in loaded
        ? loaded.default
        : undefined

    if (exported === undefined) {
      return yield* new ConfigError({
        message:
          'mail.config.ts has no default export. Export the result of defineMail({ ... }) as default.'
      })
    }

    return yield* validateMailConfig(exported)
  })
}
