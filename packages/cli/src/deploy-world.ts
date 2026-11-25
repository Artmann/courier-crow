// Test helpers shared by the deploy tests: fakes that share one call log, and
// a folder with a small bundle in it.
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Effect, Layer, Option } from 'effect'
import type { MailConfig } from '@couriercrow/core'

import { workerName } from './cloudflare/cloudflare-client'
import { CloudflareFake } from './cloudflare/cloudflare-client.fake'
import type {
  CloudflareFakeInspect,
  CloudflareFakeOptions
} from './cloudflare/cloudflare-client.fake'
import { deploy } from './deploy'
import type { DeployOptions } from './deploy'
import { MailboxApiFake } from './mailbox-api.fake'
import { localFolder } from './product'
import type {
  MailboxApiFakeCalls,
  MailboxApiFakeOptions
} from './mailbox-api.fake'
import { TerminalFake } from './terminal.fake'
import type { TerminalEntry, TerminalFakeOptions } from './terminal.fake'
import type { WranglerError } from './wrangler'
import { WranglerFake } from './wrangler.fake'

export const hostname = 'mail.acme.dev'

// The build id in the test bundle's version.json.
export const appVersion = '0.0.0-0123456789ab'

const templatePath = resolve(
  import.meta.dir,
  '../../../apps/api/wrangler.jsonc'
)

// Deploy starts with the reads of crow doctor's checks, before the plan asks
// the app for its version. Tests of what deploy does after them leave them
// out.
export function afterChecks(calls: readonly string[]): string[] {
  const start = calls.indexOf('version')

  return start === -1 ? [...calls] : calls.slice(start)
}

// A temporary folder for the config file and a bundle next to it.
export async function prepareDirectory(): Promise<{
  bundleDirectory: string
  directory: string
}> {
  const directory = await mkdtemp(join(tmpdir(), 'courier-crow-deploy-'))
  const bundleDirectory = join(directory, 'bundle')

  await mkdir(join(bundleDirectory, 'worker'), { recursive: true })
  await mkdir(join(bundleDirectory, 'web'))
  await mkdir(join(bundleDirectory, 'migrations'))
  await writeFile(
    join(bundleDirectory, 'wrangler.jsonc'),
    await readFile(templatePath, 'utf8')
  )
  await writeFile(join(bundleDirectory, 'worker', 'worker.js'), '')
  await writeFile(join(bundleDirectory, 'web', 'index.html'), '')
  await writeFile(join(bundleDirectory, 'migrations', '0001.sql'), '')
  await writeFile(
    join(bundleDirectory, 'version.json'),
    JSON.stringify({ version: appVersion })
  )

  return { bundleDirectory, directory }
}

export interface World {
  api: MailboxApiFakeOptions
  // False: the app never answers, even after wrangler deploy.
  appAnswers: boolean
  bundleDirectory: string
  calls: string[]
  cloudflare: CloudflareFakeOptions
  directory: string
  logTerminal: boolean
  options: Partial<DeployOptions>
  // True: the state of the app stays hidden until wrangler deploy has run,
  // like an app that rejects missing credentials.
  stateNeedsDeploy: boolean
  terminal: TerminalFakeOptions
  wranglerFailures: Record<string, WranglerError>
}

// The APP_VERSION in the Worker config deploy wrote, if there is one.
function writtenVersion(directory: string): string | undefined {
  try {
    const config: unknown = JSON.parse(
      readFileSync(join(directory, localFolder, 'build', 'wrangler.json'), 'utf8')
    )

    if (typeof config === 'object' && config !== null && 'vars' in config) {
      const vars: unknown = config.vars

      return typeof vars === 'object' && vars !== null && 'APP_VERSION' in vars
        ? String(vars.APP_VERSION)
        : undefined
    }

    return undefined
  } catch {
    return undefined
  }
}

// The app counts as deployed once wrangler deploy has run.
export function setup(world: Partial<World> & { directory: string }) {
  const calls = world.calls ?? []
  // With logTerminal the printed lines and questions join the call log.
  const lines: string[] = world.logTerminal === true ? calls : []
  const entries: TerminalEntry[] = []
  const inspect: Partial<CloudflareFakeInspect> = {}
  const apiCalls: MailboxApiFakeCalls = {
    appliedChanges: [],
    log: calls,
    purged: []
  }
  let deployed = false
  // What the deployed Worker answers: the APP_VERSION deploy wrote.
  let deployedVersion = appVersion

  // The answer before wrangler deploy has run.
  const initialVersion = (): Option.Option<string> => {
    const given = world.api?.version

    return typeof given === 'function' ? given() : (given ?? Option.none())
  }

  const layer = Layer.mergeAll(
    CloudflareFake(world.cloudflare, calls, inspect),
    MailboxApiFake(
      {
        ...world.api,
        ...(world.stateNeedsDeploy === true
          ? { visible: () => deployed }
          : {}),
        version: () =>
          deployed && world.appAnswers !== false
            ? Option.some(deployedVersion)
            : initialVersion()
      },
      apiCalls
    ),
    TerminalFake(world.terminal, lines, entries),
    WranglerFake(
      {
        failures: world.wranglerFailures ?? {},
        onDeploy: () => {
          deployed = true
          deployedVersion = writtenVersion(world.directory) ?? appVersion
          inspect.workers?.add(workerName)
        }
      },
      calls
    )
  )

  const run = (
    target: MailConfig,
    options: Partial<DeployOptions> = {}
  ) =>
    deploy(target, {
      accountId: 'acct',
      appWait: { everyMilliseconds: 1, upToMilliseconds: 20 },
      bundleDirectory:
        world.bundleDirectory ?? join(world.directory, 'bundle'),
      directory: world.directory,
      takeOver: false,
      yes: true,
      ...world.options,
      ...options
    }).pipe(Effect.provide(layer))

  return { apiCalls, calls, entries, inspect, layer, lines, run }
}
