#!/usr/bin/env bun
import { Effect, Layer } from 'effect'
import { FetchHttpClient } from 'effect/http'

import { CloudflareLive } from './cloudflare/cloudflare-client'
import { readCloudflareSettings, readCredentials } from './environment'
import { defaultConfigPath, loadConfig } from './load-config'
import { MailboxApiLive } from './mailbox-api'
import { buildPlan } from './plan'
import { renderPlan } from './render'

export const usage = `Usage: mailbox plan [--config <path>] [--take-over]

Commands:
  plan    Show what deploy would change. Nothing is changed.`

export type Command =
  | { _tag: 'Plan'; configPath: string; takeOver: boolean }
  | { _tag: 'Usage'; message: string }

export function parseArguments(argv: readonly string[]): Command {
  const [command, ...rest] = argv

  if (command !== 'plan') {
    return { _tag: 'Usage', message: usage }
  }

  let configPath = defaultConfigPath
  let takeOver = false

  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index]

    if (argument === '--take-over') {
      takeOver = true
    } else if (argument === '--config' && rest[index + 1] !== undefined) {
      configPath = rest[index + 1] ?? configPath
      index += 1
    } else {
      return { _tag: 'Usage', message: usage }
    }
  }

  return { _tag: 'Plan', configPath, takeOver }
}

function runPlan(command: Extract<Command, { _tag: 'Plan' }>) {
  return Effect.gen(function* () {
    const config = yield* loadConfig(command.configPath)
    const settings = yield* readCloudflareSettings(process.env)
    const credentials = yield* readCredentials(process.cwd())

    const plan = yield* buildPlan(config, { takeOver: command.takeOver }).pipe(
      Effect.provide(
        Layer.mergeAll(
          CloudflareLive(settings),
          MailboxApiLive({ credentials, hostname: config.app.hostname })
        ).pipe(Layer.provide(FetchHttpClient.layer))
      )
    )

    return renderPlan(plan, config)
  })
}

async function main(): Promise<void> {
  const command = parseArguments(process.argv.slice(2))

  if (command._tag === 'Usage') {
    console.error(command.message)
    process.exit(1)
  }

  const result = await Effect.runPromise(
    runPlan(command).pipe(
      Effect.match({
        onFailure: (error) => ({ _tag: 'Failed' as const, error }),
        onSuccess: (text) => ({ _tag: 'Printed' as const, text })
      })
    )
  )

  if (result._tag === 'Failed') {
    console.error(result.error.message)
    process.exit(1)
  }

  console.log(result.text)
}

if (import.meta.main) {
  await main()
}
