import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { Context, Effect, Layer, Schema } from 'effect'

import { workerName } from './cloudflare/cloudflare-client'

export class WranglerError extends Schema.TaggedError<WranglerError>()(
  'WranglerError',
  { message: Schema.String }
) {}

interface WranglerShape {
  // Applies the migrations in the config's migrations folder to the remote
  // database. Safe to run again: applied migrations are skipped.
  applyMigrations: (config: string) => Effect.Effect<void, WranglerError>
  deploy: (config: string) => Effect.Effect<void, WranglerError>
  // Stores a secret of the deployed Worker. The value goes to wrangler on
  // its stdin only: never on the command line, in an environment or on disk.
  putSecret: (name: string, value: string) => Effect.Effect<void, WranglerError>
}

// Runs the wrangler binary against a filled copy of the Worker config.
export class Wrangler extends Context.Service<Wrangler, WranglerShape>()(
  'Wrangler'
) {}

// ---------------------------------------------------------------------------
// Fake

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

// ---------------------------------------------------------------------------
// Live

// Five minutes per command.
export const commandTimeoutMilliseconds = 5 * 60 * 1000

export function wranglerArguments(
  subcommand: 'd1 migrations apply' | 'deploy',
  config: string
): string[] {
  return subcommand === 'deploy'
    ? ['deploy', '--config', config]
    : ['d1', 'migrations', 'apply', 'DATABASE', '--remote', '--config', config]
}

// The secret's name and the Worker's. The value is not an argument.
export function secretArguments(name: string): string[] {
  return ['secret', 'put', name, '--name', workerName]
}

// The token and the account reach wrangler through the environment only, so
// they never show up in a process list.
export function wranglerEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
  settings: { accountId: string; token: string }
): Record<string, string | undefined> {
  return {
    ...environment,
    CLOUDFLARE_ACCOUNT_ID: settings.accountId,
    CLOUDFLARE_API_TOKEN: settings.token
  }
}

export function wranglerFailedMessage(
  subcommand: 'd1 migrations apply' | 'deploy' | 'secret put'
): string {
  return `wrangler ${subcommand} failed. See the output above.`
}

// The wrangler that is installed next to this package.
async function wranglerBinary(): Promise<string> {
  const manifest = Bun.resolveSync('wrangler/package.json', import.meta.dir)
  const parsed: unknown = await Bun.file(manifest).json()
  const bin =
    typeof parsed === 'object' && parsed !== null && 'bin' in parsed
      ? parsed.bin
      : undefined
  const relative =
    typeof bin === 'object' && bin !== null && 'wrangler' in bin
      ? bin.wrangler
      : undefined

  if (typeof relative !== 'string') {
    throw new Error('The installed wrangler has no wrangler binary.')
  }

  return join(dirname(manifest), relative)
}

export function WranglerLive(settings: {
  accountId: string
  token: string
}): Layer.Layer<Wrangler> {
  const run = (subcommand: 'd1 migrations apply' | 'deploy', config: string) =>
    Effect.tryPromise({
      try: async (signal) => {
        const child = Bun.spawn({
          cmd: [
            process.execPath,
            await wranglerBinary(),
            ...wranglerArguments(subcommand, config)
          ],
          env: wranglerEnvironment(Bun.env, settings),
          killSignal: 'SIGKILL',
          signal,
          stderr: 'inherit',
          // No prompts: wrangler runs as it would in a pipeline.
          stdin: 'ignore',
          stdout: 'inherit',
          timeout: commandTimeoutMilliseconds
        })

        return await child.exited
      },
      catch: () =>
        new WranglerError({ message: wranglerFailedMessage(subcommand) })
    }).pipe(
      Effect.flatMap((code) =>
        code === 0
          ? Effect.void
          : Effect.fail(
              new WranglerError({ message: wranglerFailedMessage(subcommand) })
            )
      )
    )

  // Runs in an empty temporary folder, so no wrangler config of the current
  // folder is read; --name picks the Worker. Wrangler reads the value from
  // stdin because stdin is not a terminal.
  const putSecret = (name: string, value: string) =>
    Effect.tryPromise({
      try: async (signal) => {
        const folder = await mkdtemp(join(tmpdir(), 'courier-crow-secret-'))

        try {
          const child = Bun.spawn({
            cmd: [process.execPath, await wranglerBinary(), ...secretArguments(name)],
            cwd: folder,
            env: wranglerEnvironment(Bun.env, settings),
            killSignal: 'SIGKILL',
            signal,
            stderr: 'inherit',
            stdin: new Blob([value]),
            stdout: 'inherit',
            timeout: commandTimeoutMilliseconds
          })

          return await child.exited
        } finally {
          await rm(folder, { force: true, recursive: true })
        }
      },
      catch: () => new WranglerError({ message: wranglerFailedMessage('secret put') })
    }).pipe(
      Effect.flatMap((code) =>
        code === 0
          ? Effect.void
          : Effect.fail(new WranglerError({ message: wranglerFailedMessage('secret put') }))
      )
    )

  return Layer.succeed(
    Wrangler,
    Wrangler.of({
      applyMigrations: (config) => run('d1 migrations apply', config),
      deploy: (config) => run('deploy', config),
      putSecret
    })
  )
}
