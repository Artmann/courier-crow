import { readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

import {
  desiredState,
  EmailAddress,
  exampleConfig,
  validateMailConfig
} from '@mailbox/core'
import type { CurrentState, MailConfig } from '@mailbox/core'
import { Effect, Layer, Option, Schema } from 'effect'
import { afterEach, beforeEach, expect, test } from 'bun:test'

import { appsPolicyName, appTokenName } from './app-credentials'
import { CloudflareFake } from './cloudflare/cloudflare-client'
import type {
  CloudflareFakeInspect,
  CloudflareFakeOptions
} from './cloudflare/cloudflare-client'
import type { DeployOptions } from './deploy'
import {
  appVersion,
  hostname,
  prepareDirectory,
  setup as worldSetup
} from './deploy-world'
import type { World } from './deploy-world'
import { MailboxApiError, MailboxApiFake } from './mailbox-api'
import type { MailboxApiFakeCalls } from './mailbox-api'
import { buildPlan } from './plan'
import { renderPlan } from './render'
import { rotateAppSecret, rotateNeedsTerminalMessage } from './rotate-app-secret'
import { TerminalFake } from './terminal'
import type { TerminalFakeOptions } from './terminal'

const email = Schema.decodeUnknownSync(EmailAddress)
const chris = email('chris@example.com')
const sam = email('sam@example.com')

const withShop: MailConfig = await Effect.runPromise(
  validateMailConfig({
    ...exampleConfig,
    apps: { shop: { domain: 'acme.dev', senders: ['no-reply'], viewers: ['chris'] } }
  })
)
const withoutApps: MailConfig = await Effect.runPromise(
  validateMailConfig(exampleConfig)
)

const shopToken = appTokenName('shop', hostname)

let directory = ''
let bundleDirectory = ''

beforeEach(async () => {
  ;({ bundleDirectory, directory } = await prepareDirectory())
})

afterEach(async () => {
  await rm(directory, { force: true, recursive: true })
})

function setup(world: Partial<World> = {}) {
  const made = worldSetup({ bundleDirectory, directory, logTerminal: true, ...world })

  return {
    ...made,
    run: (target: MailConfig, options: Partial<DeployOptions> = {}) =>
      made.run(target, options)
  }
}

// What the API holds after a deploy of the config, with shop's client id.
function deployedState(config: MailConfig, clientId: string | null): CurrentState {
  const desired = desiredState(config)

  return {
    apps: desired.apps.map((app) => ({ ...app, clientId })),
    domains: desired.domains,
    mailboxes: desired.mailboxes.map((mailbox) => ({
      ...mailbox,
      state: 'active' as const
    })),
    people: desired.people
  }
}

// A deployed app at the current version, with everything set up in
// Cloudflare.
const settled: CloudflareFakeOptions = {
  accessApplications: { [hostname]: { audience: 'audience', id: 'application-0' } },
  accessPolicyEmails: [chris, sam],
  domains: {
    'acme.dev': {
      catchAllPointsToWorker: true,
      routingEnabled: true,
      sendingOnboarded: true
    }
  }
}

function credentialLines(clientId: string, secret: string): string[] {
  return [
    '',
    "App shop can now send mail. Store these in the app's environment. The secret is shown only once.",
    `  MAILBOX_URL=https://${hostname}`,
    `  MAILBOX_CLIENT_ID=${clientId}`,
    `  MAILBOX_CLIENT_SECRET=${secret}`
  ]
}

function tokenNamed(
  inspect: Partial<CloudflareFakeInspect>,
  name: string
): { clientId: string; id: string } {
  const found = [...(inspect.tokens?.values() ?? [])].find(
    (token) => token.name === name
  )

  if (found === undefined) {
    throw new Error(`No token named ${name}.`)
  }

  return found
}

async function filesUnder(folder: string): Promise<string> {
  const names = await readdir(folder, { recursive: true, withFileTypes: true })
  const contents = await Promise.all(
    names
      .filter((entry) => entry.isFile())
      .map((entry) => readFile(join(entry.parentPath, entry.name), 'utf8'))
  )

  return contents.join('\n')
}

test('a first deploy with an app gives it a token in its own policy and prints its credentials once', async () => {
  const { apiCalls, calls, inspect, layer, run } = setup()
  const result = await Effect.runPromise(run(withShop))
  const token = tokenNamed(inspect, shopToken)
  const secret = `secret-${token.id}`

  expect(result.applied).toEqual(true)
  expect(calls.slice(calls.indexOf('applyChanges 11'))).toEqual([
    'applyChanges 11',
    'Applying credentials for apps.',
    'currentState',
    'findAccessApplication mail.acme.dev',
    'accessPolicies application-1',
    'serviceTokens',
    `createServiceToken ${shopToken}`,
    `createAccessPolicy application-1 ${appsPolicyName}`,
    'applyChanges 1',
    'Deploy finished.',
    ...credentialLines(token.clientId, secret)
  ])
  expect(calls.filter((line) => line.includes(secret)).length).toEqual(1)
  expect(apiCalls.appliedChanges.at(-1)).toEqual([
    { _tag: 'SetAppClient', clientId: token.clientId, name: 'shop' }
  ])
  expect(
    inspect.policies?.find((policy) => policy.name === appsPolicyName)
  ).toEqual({
    decision: 'non_identity',
    id: expect.any(String),
    include: [{ _tag: 'ServiceToken', tokenId: token.id }],
    name: appsPolicyName,
    serviceTokenIds: [token.id]
  })
  expect(
    inspect.policies?.find((policy) => policy.name === 'Mailbox deploy')
      ?.serviceTokenIds
  ).toEqual([tokenNamed(inspect, `mailbox deploy ${hostname}`).id])
  expect(await filesUnder(directory)).not.toContain(secret)

  const again = await Effect.runPromise(
    buildPlan(withShop, { appVersion, takeOver: false }).pipe(Effect.provide(layer))
  )

  expect(renderPlan(again, withShop)).toEqual(
    'No changes. Everything matches mail.config.ts.'
  )
})

test('removing an app removes its token from the policy and deletes it', async () => {
  const { apiCalls, calls, inspect, run } = setup({
    api: {
      state: Option.some(deployedState(withShop, 'client-shop')),
      version: Option.some(appVersion)
    },
    cloudflare: {
      ...settled,
      appsPolicyTokenIds: ['token-shop'],
      serviceTokens: [
        { clientId: 'client-shop', id: 'token-shop', name: shopToken },
        { clientId: 'client-other', id: 'token-other', name: 'something else' }
      ]
    }
  })

  await Effect.runPromise(run(withoutApps))

  expect(calls.find((line) => line.startsWith('Apps'))).toEqual(
    'Apps\n  - remove app shop (its log is kept)'
  )
  expect(apiCalls.appliedChanges).toEqual([[{ _tag: 'RemoveApp', name: 'shop' }]])
  expect(calls.slice(calls.indexOf('applyChanges 1'))).toEqual([
    'applyChanges 1',
    'Applying credentials for apps.',
    'currentState',
    'findAccessApplication mail.acme.dev',
    'accessPolicies application-0',
    'serviceTokens',
    `deleteAccessPolicy application-0 policy-apps-seed`,
    'deleteServiceToken token-shop',
    'Deploy finished.'
  ])
  expect([...(inspect.tokens?.keys() ?? [])]).toEqual(['token-other'])
})

test('credentials the API saved although its answer was lost are printed, not lost', async () => {
  const { calls, inspect, run } = setup({
    api: {
      answerLostOnCall: {
        call: 2,
        error: new MailboxApiError({ message: 'The answer was lost.' })
      },
      state: Option.some(deployedState(withoutApps, null)),
      version: Option.some(appVersion)
    },
    cloudflare: settled
  })

  const result = await Effect.runPromise(run(withShop))
  const token = tokenNamed(inspect, shopToken)

  expect(result.applied).toEqual(true)
  expect(calls.slice(calls.indexOf('applyChanges 1'))).toEqual([
    'applyChanges 1',
    'currentState',
    'Deploy finished.',
    ...credentialLines(token.clientId, `secret-${token.id}`)
  ])
})

test('a token whose app never got it is replaced on the next deploy, which says so', async () => {
  const failing = new MailboxApiError({ message: 'The app did not answer.' })
  const first = setup({
    api: {
      applyFailureOnCall: { call: 2, error: failing },
      state: Option.some(deployedState(withoutApps, null)),
      version: Option.some(appVersion)
    },
    cloudflare: settled
  })

  const error = await Effect.runPromise(Effect.flip(first.run(withShop)))

  expect(error).toEqual(
    new MailboxApiError({
      message:
        'Could not save the credentials of shop. Run deploy again; if it shows no changes, run mailbox rotate-app-secret shop.'
    })
  )
  expect(first.calls.some((line) => line.startsWith('  MAILBOX_CLIENT_SECRET'))).toEqual(
    false
  )

  // The first run left its token behind, in the policy. The next run starts
  // from that world.
  expect(
    first.inspect.policies?.find((policy) => policy.name === appsPolicyName)
      ?.serviceTokenIds
  ).toEqual([tokenNamed(first.inspect, shopToken).id])

  const orphan = { clientId: 'client-orphan', id: 'token-orphan', name: shopToken }
  const second = setup({
    api: {
      state: Option.some(deployedState(withShop, null)),
      version: Option.some(appVersion)
    },
    cloudflare: {
      ...settled,
      appsPolicyTokenIds: [orphan.id],
      serviceTokens: [orphan]
    }
  })

  await Effect.runPromise(second.run(withShop))

  const fresh = tokenNamed(second.inspect, shopToken)

  expect(second.calls.find((line) => line.startsWith('Apps'))).toEqual(
    'Apps\n  ~ create new credentials for shop (the last deploy did not finish)'
  )
  expect(fresh.id).not.toEqual(orphan.id)
  expect(second.calls.slice(second.calls.indexOf('serviceTokens'))).toEqual([
    'serviceTokens',
    'App shop got new credentials because the previous deploy did not finish.',
    `createServiceToken ${shopToken}`,
    `updateAccessPolicy application-0 policy-apps-seed`,
    `deleteServiceToken ${orphan.id}`,
    'applyChanges 1',
    'Deploy finished.',
    ...credentialLines(fresh.clientId, `secret-${fresh.id}`)
  ])
  expect(
    second.inspect.policies?.find((policy) => policy.name === appsPolicyName)
      ?.serviceTokenIds
  ).toEqual([fresh.id])
})

// The rotate command against the fakes.
function rotateWorld(terminal: TerminalFakeOptions) {
  const calls: string[] = []
  const inspect: Partial<CloudflareFakeInspect> = {}
  const apiCalls: MailboxApiFakeCalls = { appliedChanges: [], log: calls, purged: [] }
  const layer = Layer.mergeAll(
    CloudflareFake(
      {
        ...settled,
        appsPolicyTokenIds: ['token-shop'],
        serviceTokens: [{ clientId: 'client-shop', id: 'token-shop', name: shopToken }]
      },
      calls,
      inspect
    ),
    MailboxApiFake(
      {
        state: Option.some(deployedState(withShop, 'client-shop')),
        version: Option.some(appVersion)
      },
      apiCalls
    ),
    TerminalFake(terminal, calls)
  )

  return {
    apiCalls,
    calls,
    inspect,
    run: (name: string) =>
      rotateAppSecret(name, hostname).pipe(Effect.provide(layer))
  }
}

test('rotate-app-secret asks, swaps the token, and prints the new values', async () => {
  const { apiCalls, calls, inspect, run } = rotateWorld({ answers: ['yes'] })

  await Effect.runPromise(run('shop'))

  const fresh = tokenNamed(inspect, shopToken)

  expect(calls).toEqual([
    'currentState',
    '? Rotate the secret of shop? The current secret stops working at once. (yes/no)',
    'findAccessApplication mail.acme.dev',
    'accessPolicies application-0',
    'serviceTokens',
    `createServiceToken ${shopToken}`,
    'updateAccessPolicy application-0 policy-apps-seed',
    'applyChanges 1',
    'deleteServiceToken token-shop',
    ...credentialLines(fresh.clientId, `secret-${fresh.id}`)
  ])
  expect(apiCalls.appliedChanges).toEqual([
    [{ _tag: 'SetAppClient', clientId: fresh.clientId, name: 'shop' }]
  ])
  expect([...(inspect.tokens?.keys() ?? [])]).toEqual([fresh.id])
})

test('rotate-app-secret changes nothing unless the answer is yes, and needs a terminal', async () => {
  const declined = rotateWorld({ answers: ['no'] })

  await Effect.runPromise(declined.run('shop'))

  expect(declined.calls).toEqual([
    'currentState',
    '? Rotate the secret of shop? The current secret stops working at once. (yes/no)',
    'Nothing was changed.'
  ])

  const piped = rotateWorld({ stdinIsTerminal: false })
  const error = await Effect.runPromise(Effect.flip(piped.run('shop')))

  expect(error.message).toEqual(rotateNeedsTerminalMessage)
  expect(piped.calls).toEqual([])
})

test('rotate-app-secret names an app that is not deployed', async () => {
  const { run } = rotateWorld({ answers: ['yes'] })
  const error = await Effect.runPromise(Effect.flip(run('blog')))

  expect(error.message).toEqual(
    'There is no app named blog in the deployed app. Add it to apps in mail.config.ts and run mailbox deploy.'
  )
})
