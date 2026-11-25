import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { desiredState, exampleConfig, validateMailConfig } from '@couriercrow/core'
import type { CurrentState, MailConfig } from '@couriercrow/core'
import { Effect, Layer, Option } from 'effect'
import { afterEach, beforeEach, expect, test } from 'bun:test'

import { appNeedsTerminalMessage } from './app-credentials'
import { parseArguments, usage } from './bin'
import { DeployFailed } from './cloudflare/first-run'
import { credentialsShowNeedsTerminalMessage, showCredentials } from './credentials-show'
import { ciCredentialsMessage } from './deploy'
import { hostname, prepareDirectory, setup } from './deploy-world'
import { TerminalFake } from './terminal.fake'

const withShop: MailConfig = await Effect.runPromise(
  validateMailConfig({
    ...exampleConfig,
    apps: { shop: { domain: 'acme.dev', senders: ['no-reply'], viewers: ['chris'] } }
  })
)

let directory = ''
let bundleDirectory = ''

beforeEach(async () => {
  ;({ bundleDirectory, directory } = await prepareDirectory())
})

afterEach(async () => {
  await rm(directory, { force: true, recursive: true })
})

const notATerminal = { stdinIsTerminal: false, stdoutIsTerminal: false }

// The deploy credentials CI has in its secrets, known to the deploy policy.
const ciEnvironment = {
  COURIER_CROW_DEPLOY_CLIENT_ID: 'client-ci',
  COURIER_CROW_DEPLOY_CLIENT_SECRET: 'secret-ci'
}

function deployedState(config: MailConfig): CurrentState {
  const desired = desiredState(config)

  return {
    apps: desired.apps.map((app) => ({ ...app, clientId: null })),
    domains: desired.domains,
    mailboxes: desired.mailboxes.map((mailbox) => ({ ...mailbox, state: 'active' as const })),
    people: desired.people,
    seriesProvider: desired.seriesProvider
  }
}

test('a first deploy without a terminal stops before it changes anything', async () => {
  const { calls, run } = setup({ bundleDirectory, directory, terminal: notATerminal })
  const error = await Effect.runPromise(Effect.flip(run(withShop)))

  expect(error).toEqual(new DeployFailed({ message: ciCredentialsMessage }))
  expect(ciCredentialsMessage).toEqual(
    'Deploy credentials are missing or no longer valid. Run bunx couriercrow deploy once from a terminal, then copy the values with bunx couriercrow credentials show into your CI secrets.'
  )
  expect(calls.some((call) => /^(create|delete|update|set|enable|onboard)/.test(call))).toEqual(
    false
  )
})

test('without a terminal, credentials the deploy policy does not know stop the deploy', async () => {
  const { run } = setup({
    bundleDirectory,
    cloudflare: {
      accessApplications: { [hostname]: { audience: 'audience', id: 'application-0' } },
      deployPolicyTokenId: 'token-deploy',
      serviceTokens: [{ clientId: 'client-other', id: 'token-deploy', name: `courier-crow deploy ${hostname}` }]
    },
    directory,
    options: { environment: ciEnvironment },
    terminal: notATerminal
  })

  expect(await Effect.runPromise(Effect.flip(run(withShop)))).toEqual(
    new DeployFailed({ message: ciCredentialsMessage })
  )
})

// An older app is deployed, so deploy deploys the app with the credentials
// from the environment, and shop has no credentials yet.
test('from CI: deploys with the credentials from the environment, and prints no secret', async () => {
  const { calls, entries, run } = setup({
    api: { state: Option.some(deployedState(withShop)), version: Option.some('0.0.0-old') },
    bundleDirectory,
    cloudflare: {
      accessApplications: { [hostname]: { audience: 'audience', id: 'application-0' } },
      deployPolicyTokenId: 'token-deploy',
      serviceTokens: [{ clientId: 'client-ci', id: 'token-deploy', name: `courier-crow deploy ${hostname}` }]
    },
    directory,
    logTerminal: true,
    options: { environment: ciEnvironment },
    terminal: notATerminal
  })
  const result = await Effect.runPromise(run(withShop))
  const output = entries.map((entry) => entry.text).join('\n')

  expect(result.applied).toEqual(true)
  expect(result.warnings).toEqual([appNeedsTerminalMessage('shop')])
  expect(appNeedsTerminalMessage('shop')).toEqual(
    'App shop needs credentials. Run bunx couriercrow deploy from a terminal to create and see them.'
  )
  expect(calls.filter((call) => call.startsWith('createServiceToken'))).toEqual([])
  expect(output.includes('secret-')).toEqual(false)
  expect(output.includes('Deploy finished.')).toEqual(true)
})

async function writeCredentials(clientId: string, clientSecret: string) {
  await mkdir(join(directory, '.courier-crow'), { recursive: true })
  await writeFile(
    join(directory, '.courier-crow', 'credentials.json'),
    JSON.stringify({ clientId, clientSecret })
  )
}

function show(answers: readonly string[], terminal = {}) {
  const lines: string[] = []

  return {
    lines,
    result: Effect.runPromise(
      showCredentials(directory).pipe(
        Effect.provide(Layer.mergeAll(TerminalFake({ answers, ...terminal }, lines))),
        Effect.result
      )
    )
  }
}

test('credentials show prints the two values once, after the word is typed', async () => {
  await writeCredentials('id.access', 'the-secret')

  const { lines, result } = show(['show'])

  expect(await result).toEqual(expect.objectContaining({ _tag: 'Success' }))
  expect(lines).toEqual([
    '? These are the deploy credentials: anyone who has them can change who has access to your mail. Type show to print them:',
    'COURIER_CROW_DEPLOY_CLIENT_ID=id.access',
    'COURIER_CROW_DEPLOY_CLIENT_SECRET=the-secret',
    'Store them as secrets of your CI, under these names.'
  ])
})

test('credentials show prints nothing for another answer', async () => {
  await writeCredentials('id.access', 'the-secret')

  const { lines, result } = show(['yes'])

  expect(await result).toEqual(expect.objectContaining({ _tag: 'Success' }))
  expect(lines.slice(1)).toEqual(['Nothing was printed.'])
})

test('parses credentials show', () => {
  expect([
    parseArguments(['credentials', 'show']),
    parseArguments(['credentials', 'show', '--config', 'a/mail.ts']),
    parseArguments(['credentials']),
    parseArguments(['credentials', 'show', '--yes'])
  ]).toEqual([
    { _tag: 'CredentialsShow', configPath: './mail.config.ts' },
    { _tag: 'CredentialsShow', configPath: 'a/mail.ts' },
    { _tag: 'Usage', message: usage },
    { _tag: 'Usage', message: usage }
  ])
})

test('credentials show refuses without a terminal, and without credentials', async () => {
  await writeCredentials('id.access', 'the-secret')

  const piped = show(['show'], notATerminal)

  expect(await piped.result).toEqual(
    expect.objectContaining({ failure: new DeployFailed({ message: credentialsShowNeedsTerminalMessage }) })
  )
  expect(credentialsShowNeedsTerminalMessage).toEqual(
    'bunx couriercrow credentials show prints secrets, so it runs only in a terminal.'
  )
  expect(piped.lines).toEqual([])

  await rm(join(directory, '.courier-crow'), { force: true, recursive: true })

  expect(await show(['show']).result).toEqual(
    expect.objectContaining({
      failure: new DeployFailed({
        message:
          'There are no deploy credentials in .courier-crow/credentials.json. Run bunx couriercrow deploy from a terminal first.'
      })
    })
  )
})
