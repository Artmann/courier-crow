#!/usr/bin/env bun
import { dirname, resolve } from 'node:path'

import { EmailAddress } from '@couriercrow/core'
import { Effect, Layer, Option, Result, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'

import packageJson from '../package.json'
import { appVersionFor, isSourceCheckout, readAppVersion } from './build-config'
import { CloudflareLive } from './cloudflare/cloudflare-live'
import { deploy } from './deploy'
import {
  accountChecks,
  bundleCheck,
  configCheck,
  doctorFailedMessage,
  doctorLines,
  hasFailed,
  localChecks
} from './doctor'
import { showCredentials } from './credentials-show'
import {
  credentialsFromEnvironment,
  readCloudflareSettings,
  readCredentials,
  readCredentialsSync
} from './environment'
import { initFlagExamples, initFlagNames, initProject } from './init'
import type { InitFlags } from './init'
import { defaultConfigPath, loadConfig } from './load-config'
import { MailboxApiLive } from './mailbox-api'
import { buildPlan } from './plan'
import { printable } from './printable'
import { purgeWithConfirmation } from './purge'
import { renderPlan } from './render'
import { rotateAppSecret } from './rotate-app-secret'
import { bunVersionProblem } from './runtime'
import { secretNames, setSecret } from './set-secret'
import type { SecretName } from './set-secret'
import { TerminalLive } from './terminal'
import { WranglerLive } from './wrangler'

export const cliVersion = packageJson.version

export const usage = `Usage: crow <command> [--config <path>]

Commands:
  init                         Write package.json, mail.config.ts, .gitignore and .env.example here.
                               Asks for what it needs, or takes --hostname, --domain, --mailbox,
                               --name and --email.
  doctor                       Check the token, its permissions, the plan, Zero Trust and the
                               domains. Nothing is changed.
  plan [--take-over]           Show what deploy would change. Nothing is changed.
  deploy [--take-over] [--yes] [--skip-checks]
                               Apply the changes. --yes skips the question. --skip-checks
                               skips the checks of doctor that deploy runs first.
  purge <address>              Delete an archived mailbox and all its mail for good.
  rotate-app-secret <name>     Give an app a new secret. The old one stops working at once.
  set-secret RESEND_API_KEY    Store the Resend key in the app. Asks for it, or reads it from stdin.
  credentials show             Print the deploy credentials once, to store them as CI secrets.

  --version                    Print the version of Courier Crow.`

export const configNeedsPath =
  '--config needs a path, for example --config ./mail.config.ts'

export const purgeNeedsAddress =
  'purge needs the address of an archived mailbox, for example: bunx couriercrow purge hello@acme.dev'

export const rotateNeedsName =
  'rotate-app-secret needs the name of an app in mail.config.ts, for example: bunx couriercrow rotate-app-secret shop'

export const setSecretNeedsName =
  'set-secret takes the name of the secret, and only RESEND_API_KEY for now: bunx couriercrow set-secret RESEND_API_KEY. It asks for the value, or reads it from stdin.'

export type Command =
  | { _tag: 'CredentialsShow'; configPath: string }
  | { _tag: 'Deploy'; configPath: string; skipChecks: boolean; takeOver: boolean; yes: boolean }
  | { _tag: 'Doctor'; configPath: string }
  | { _tag: 'Init'; flags: InitFlags }
  | { _tag: 'Plan'; configPath: string; takeOver: boolean }
  | { _tag: 'Purge'; address: EmailAddress; configPath: string }
  | { _tag: 'RotateAppSecret'; configPath: string; name: string }
  | { _tag: 'SetSecret'; configPath: string; name: SecretName }
  | { _tag: 'Usage'; message: string }
  | { _tag: 'Version' }

const commands = ['deploy', 'doctor', 'plan', 'purge', 'rotate-app-secret', 'set-secret'] as const

function isSecretName(value: string | undefined): value is SecretName {
  return secretNames.some((name) => name === value)
}

function isCommand(value: string | undefined): value is (typeof commands)[number] {
  return commands.some((command) => command === value)
}

const appNamePattern = /^[a-z0-9-]+$/
const decodeEmailAddress = Schema.decodeUnknownOption(EmailAddress)

// The app's files: built by bun run build in the repository, shipped inside
// an installed package.
const bundleDirectory = resolve(import.meta.dir, '..', 'bundle')

// A defect can carry text from Cloudflare or the API, so it is made
// printable like every other message.
export function defectMessage(defect: unknown): string {
  const message = defect instanceof Error ? defect.message : String(defect)

  return `Something went wrong inside Courier Crow: ${printable(message)}. This is a bug.`
}

function isInitFlag(value: string): value is (typeof initFlagNames)[number] {
  return initFlagNames.some((name) => name === value)
}

// crow init [--hostname <host>] [--domain <domain>] [--mailbox <name>]
// [--name <name>] [--email <address>]
function parseInit(rest: readonly string[]): Command {
  const flags: InitFlags = {}

  for (let index = 0; index < rest.length; index += 2) {
    const name = (rest[index] ?? '').replace(/^--/, '')
    const value = rest[index + 1]

    if (!(rest[index] ?? '').startsWith('--') || !isInitFlag(name)) {
      return { _tag: 'Usage', message: usage }
    }

    if (value === undefined || value.startsWith('--')) {
      return {
        _tag: 'Usage',
        message: `--${name} needs a value, for example --${name} ${initFlagExamples[name]}`
      }
    }

    flags[name] = value
  }

  return { _tag: 'Init', flags }
}

// crow credentials show [--config <path>]
function parseCredentials(rest: readonly string[]): Command {
  if (rest[0] !== 'show' || rest.length === 2 || rest.length > 3) {
    return rest.length === 2 && rest[1] === '--config'
      ? { _tag: 'Usage', message: configNeedsPath }
      : { _tag: 'Usage', message: usage }
  }

  const path = rest[2]

  if (path === undefined) {
    return { _tag: 'CredentialsShow', configPath: defaultConfigPath }
  }

  if (rest[1] !== '--config' || path.startsWith('--')) {
    return { _tag: 'Usage', message: rest[1] === '--config' ? configNeedsPath : usage }
  }

  return { _tag: 'CredentialsShow', configPath: path }
}

export function parseArguments(argv: readonly string[]): Command {
  const [command, ...rest] = argv

  if ((command === '--version' || command === '-v') && rest.length === 0) {
    return { _tag: 'Version' }
  }

  if (command === 'init') {
    return parseInit(rest)
  }

  if (command === 'credentials') {
    return parseCredentials(rest)
  }

  if (!isCommand(command)) {
    return { _tag: 'Usage', message: usage }
  }

  const takesName =
    command === 'purge' || command === 'rotate-app-secret' || command === 'set-secret'
  let configPath = defaultConfigPath
  let skipChecks = false
  let takeOver = false
  let yes = false
  const positional: string[] = []

  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index] ?? ''

    if (argument === '--take-over' && !takesName && command !== 'doctor') {
      takeOver = true
    } else if (argument === '--yes' && command === 'deploy') {
      yes = true
    } else if (argument === '--skip-checks' && command === 'deploy') {
      skipChecks = true
    } else if (argument === '--config') {
      const value = rest[index + 1]

      if (value === undefined || value.startsWith('--')) {
        return { _tag: 'Usage', message: configNeedsPath }
      }

      configPath = value
      index += 1
    } else if (takesName && !argument.startsWith('--')) {
      positional.push(argument)
    } else {
      return { _tag: 'Usage', message: usage }
    }
  }

  if (command === 'doctor') {
    return { _tag: 'Doctor', configPath }
  }

  if (command === 'plan') {
    return { _tag: 'Plan', configPath, takeOver }
  }

  if (command === 'deploy') {
    return { _tag: 'Deploy', configPath, skipChecks, takeOver, yes }
  }

  if (command === 'rotate-app-secret') {
    const [name] = positional

    return positional.length === 1 && name !== undefined && appNamePattern.test(name)
      ? { _tag: 'RotateAppSecret', configPath, name }
      : { _tag: 'Usage', message: rotateNeedsName }
  }

  if (command === 'set-secret') {
    const [name] = positional

    return positional.length === 1 && isSecretName(name)
      ? { _tag: 'SetSecret', configPath, name }
      : { _tag: 'Usage', message: setSecretNeedsName }
  }

  const address = decodeEmailAddress(positional[0])

  if (positional.length !== 1 || address._tag === 'None') {
    return { _tag: 'Usage', message: purgeNeedsAddress }
  }

  return { _tag: 'Purge', address: address.value, configPath }
}

// What a finished command leaves for the person: text for stdout and
// warnings for stderr.
interface Outcome {
  text: string | undefined
  warnings: readonly string[]
}

// The API of the app, with the deploy credentials from the two variables or
// from the file next to the config. The file is read for every request:
// deploy creates it while it runs.
function apiLive(directory: string, hostname: string) {
  return MailboxApiLive({
    credentials: () => readCredentialsSync(directory, process.env),
    credentialsFromEnvironment: credentialsFromEnvironment(process.env),
    hostname
  })
}

function runPlan(command: Extract<Command, { _tag: 'Plan' }>) {
  return Effect.gen(function* () {
    const config = yield* loadConfig(command.configPath)
    const settings = yield* readCloudflareSettings(process.env)
    const directory = dirname(resolve(command.configPath))

    // Names a variable that is set without the other.
    yield* readCredentials(directory, process.env)

    const appVersion = appVersionFor(
      yield* readAppVersion(bundleDirectory, 'plan'),
      config.app.branding
    )

    const plan = yield* buildPlan(config, {
      appVersion,
      takeOver: command.takeOver
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          CloudflareLive({ ...settings, hostname: config.app.hostname }),
          apiLive(directory, config.app.hostname)
        ).pipe(Layer.provide(FetchHttpClient.layer))
      )
    )

    const outcome: Outcome = { text: renderPlan(plan, config), warnings: [] }

    return outcome
  })
}

function runDeploy(command: Extract<Command, { _tag: 'Deploy' }>) {
  return Effect.gen(function* () {
    const config = yield* loadConfig(command.configPath)
    const settings = yield* readCloudflareSettings(process.env)
    const directory = dirname(resolve(command.configPath))

    yield* readCredentials(directory, process.env)

    const result = yield* deploy(config, {
      accountId: settings.accountId,
      bundleDirectory,
      directory,
      environment: process.env,
      skipChecks: command.skipChecks,
      takeOver: command.takeOver,
      yes: command.yes
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mergeAll(
            CloudflareLive({ ...settings, hostname: config.app.hostname }),
            apiLive(directory, config.app.hostname)
          ).pipe(Layer.provide(FetchHttpClient.layer)),
          WranglerLive(settings),
          TerminalLive
        )
      )
    )

    // Deploy printed its warnings to stderr when they happened.
    void result

    const outcome: Outcome = { text: undefined, warnings: [] }

    return outcome
  })
}

function runPurge(command: Extract<Command, { _tag: 'Purge' }>) {
  return Effect.gen(function* () {
    const config = yield* loadConfig(command.configPath)
    const directory = dirname(resolve(command.configPath))

    const result = yield* purgeWithConfirmation(command.address).pipe(
      Effect.provide(
        Layer.mergeAll(
          apiLive(directory, config.app.hostname).pipe(Layer.provide(FetchHttpClient.layer)),
          TerminalLive
        )
      )
    )

    const outcome: Outcome = {
      text: `Deleted ${command.address} and ${result.deletedMessages} messages.`,
      warnings: []
    }

    return outcome
  })
}

function runRotateAppSecret(
  command: Extract<Command, { _tag: 'RotateAppSecret' }>
) {
  return Effect.gen(function* () {
    const config = yield* loadConfig(command.configPath)
    const settings = yield* readCloudflareSettings(process.env)
    const directory = dirname(resolve(command.configPath))

    yield* rotateAppSecret(command.name, config.app.hostname).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mergeAll(
            CloudflareLive({ ...settings, hostname: config.app.hostname }),
            apiLive(directory, config.app.hostname)
          ).pipe(Layer.provide(FetchHttpClient.layer)),
          TerminalLive
        )
      )
    )

    // The command printed the new values itself.
    const outcome: Outcome = { text: undefined, warnings: [] }

    return outcome
  })
}

// Every check prints a line, also when an earlier one failed; the Cloudflare
// checks run once both variables are set. Fails when a line failed.
function runDoctor(command: Extract<Command, { _tag: 'Doctor' }>) {
  return Effect.gen(function* () {
    const checks = localChecks(Bun.version, process.env)
    const loaded = yield* loadConfig(command.configPath).pipe(Effect.result)
    const version = yield* readAppVersion(bundleDirectory, 'deploy').pipe(Effect.result)
    const config = Result.isSuccess(loaded) ? loaded.success : undefined
    const settings = yield* readCloudflareSettings(process.env).pipe(Effect.result)

    checks.push(configCheck(loaded), bundleCheck(version))

    if (Result.isSuccess(settings)) {
      const hostname = config?.app.hostname ?? ''
      const directory = dirname(resolve(command.configPath))
      const credentials = yield* readCredentials(directory, process.env).pipe(Effect.result)

      if (Result.isFailure(credentials)) {
        checks.push({ mark: 'fail', text: credentials.failure.message })
      }

      checks.push(
        ...(yield* accountChecks(config, {
          appVersion: Result.isSuccess(version)
            ? appVersionFor(version.success, config?.app.branding)
            : undefined,
          forDeploy: false,
          hasCredentials: Result.isSuccess(credentials) && Option.isSome(credentials.success)
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              CloudflareLive({ ...settings.success, hostname }),
              apiLive(directory, hostname)
            ).pipe(Layer.provide(FetchHttpClient.layer))
          )
        ))
      )
    } else {
      checks.push({
        mark: 'skip',
        text: 'The Cloudflare checks need CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID.'
      })
    }

    for (const line of doctorLines(checks)) {
      console.log(line)
    }

    if (hasFailed(checks)) {
      return yield* Effect.fail({ message: `\n${doctorFailedMessage}` })
    }

    const outcome: Outcome = { text: undefined, warnings: [] }

    return outcome
  })
}

// Writes into the folder the command runs in. Needs no config and no
// Cloudflare settings.
function runInit(command: Extract<Command, { _tag: 'Init' }>) {
  return Effect.gen(function* () {
    // In the repository the bundle sits next to the API sources, as
    // checkBundle tells them apart.
    const fromSource = yield* Effect.promise(() => isSourceCheckout(bundleDirectory))

    yield* initProject(process.cwd(), command.flags, { fromSource }).pipe(
      Effect.provide(TerminalLive)
    )

    const outcome: Outcome = { text: undefined, warnings: [] }

    return outcome
  })
}

// Needs only the Cloudflare settings: the Worker is found by its name. The
// value never passes through the Outcome.
function runSetSecret(command: Extract<Command, { _tag: 'SetSecret' }>) {
  return Effect.gen(function* () {
    const config = yield* loadConfig(command.configPath)
    const settings = yield* readCloudflareSettings(process.env)

    yield* setSecret(command.name).pipe(
      Effect.provide(
        Layer.mergeAll(
          CloudflareLive({ ...settings, hostname: config.app.hostname }).pipe(
            Layer.provide(FetchHttpClient.layer)
          ),
          TerminalLive,
          WranglerLive(settings)
        )
      )
    )

    const outcome: Outcome = { text: undefined, warnings: [] }

    return outcome
  })
}

function runCommand(
  command: Exclude<Command, { _tag: 'Usage' } | { _tag: 'Version' }>
): Effect.Effect<Outcome, { message: string }> {
  switch (command._tag) {
    case 'CredentialsShow':
      return showCredentials(dirname(resolve(command.configPath))).pipe(
        Effect.provide(TerminalLive),
        Effect.as({ text: undefined, warnings: [] })
      )
    case 'Deploy':
      return runDeploy(command)
    case 'Doctor':
      return runDoctor(command)
    case 'Init':
      return runInit(command)
    case 'Plan':
      return runPlan(command)
    case 'Purge':
      return runPurge(command)
    case 'RotateAppSecret':
      return runRotateAppSecret(command)
    case 'SetSecret':
      return runSetSecret(command)
  }
}

// bin/crow.js calls this once it knows it runs on Bun.
export async function main(): Promise<void> {
  const tooOld = bunVersionProblem(Bun.version)

  if (tooOld !== undefined) {
    console.error(tooOld)
    process.exit(1)
  }

  const command = parseArguments(process.argv.slice(2))

  if (command._tag === 'Usage') {
    console.error(command.message)
    process.exit(1)
  }

  if (command._tag === 'Version') {
    console.log(cliVersion)

    return
  }

  try {
    const running = runCommand(command)

    const result = await Effect.runPromise(
      running.pipe(
        Effect.match({
          onFailure: (error) => ({ _tag: 'Failed' as const, error }),
          onSuccess: (outcome) => ({ _tag: 'Done' as const, outcome })
        })
      )
    )

    if (result._tag === 'Failed') {
      console.error(result.error.message)
      process.exit(1)
    }

    for (const warning of result.outcome.warnings) {
      console.error(warning)
    }

    if (result.outcome.text !== undefined) {
      console.log(result.outcome.text)
    }
  } catch (defect) {
    // Only a bug gets here: every expected failure is an Effect error above.
    console.error(defectMessage(defect))

    if (process.env['COURIER_CROW_DEBUG'] === '1' && defect instanceof Error) {
      console.error(defect.stack)
    }

    process.exit(1)
  }
}

if (import.meta.main) {
  await main()
}
