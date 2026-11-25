// A fake of the wrangler binary, for tests. Not shipped: the package's
// files leave out *.fake.ts.
import { Effect, Layer } from 'effect'

import { Wrangler } from './wrangler'
import type { WranglerError } from './wrangler'

export interface WranglerFakeOptions {
  // Runs when a deploy succeeds.
  onDeploy?: () => void
  // Gets the value of a secret that was stored. It is not in `calls`.
  onSecret?: (value: string) => void
  // Fails one command, by its name: applyMigrations, deploy or putSecret.
  failures?: Readonly<Record<string, WranglerError>>
}

// Records every call in `calls`, in order.
export function WranglerFake(
  options: WranglerFakeOptions = {},
  calls: string[] = []
): Layer.Layer<Wrangler> {
  const run = (name: string, config: string, after: () => void) =>
    Effect.suspend(() => {
      calls.push(`wrangler ${name} ${config}`)

      const failure = options.failures?.[name]

      if (failure !== undefined) {
        return Effect.fail(failure)
      }

      return Effect.sync(after)
    })

  return Layer.succeed(
    Wrangler,
    Wrangler.of({
      applyMigrations: (config) =>
        run('applyMigrations', config, () => undefined),
      deploy: (config) =>
        run('deploy', config, () => {
          options.onDeploy?.()
        }),
      putSecret: (name, value) =>
        run('putSecret', name, () => {
          options.onSecret?.(value)
        })
    })
  )
}
