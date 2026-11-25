import { readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

import {
  desiredState,
  EmailAddress,
  exampleConfig,
  validateMailConfig
} from '@couriercrow/core'
import type { CurrentState, MailConfig } from '@couriercrow/core'
import { Effect, Layer, Option, Schema } from 'effect'
import { afterEach, beforeEach, expect, test } from 'bun:test'

import { appsPolicyName, appTokenName } from './app-credentials'
import { CloudflareError } from './cloudflare/cloudflare-client'
import { CloudflareFake } from './cloudflare/cloudflare-client.fake'
import type {
  CloudflareFakeInspect,
  CloudflareFakeOptions
} from './cloudflare/cloudflare-client.fake'
import type { DeployOptions } from './deploy'
import {
  appVersion,
  hostname,
  prepareDirectory,
  setup as worldSetup
} from './deploy-world'
import type { World } from './deploy-world'
import { MailboxApi, MailboxApiError } from './mailbox-api'
import { MailboxApiFake } from './mailbox-api.fake'
import type { MailboxApiFakeCalls, MailboxApiFakeOptions } from './mailbox-api.fake'
import { buildPlan } from './plan'
import { renderPlan } from './render'
import { rotateAppSecret, rotateNeedsTerminalMessage } from './rotate-app-secret'
import { TerminalFake } from './terminal.fake'
import type { TerminalFakeOptions } from './terminal.fake'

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
    people: desired.people,
    seriesProvider: desired.seriesProvider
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
    `  COURIER_CROW_URL=https://${hostname}`,
    `  COURIER_CROW_CLIENT_ID=${clientId}`,
    `  COURIER_CROW_CLIENT_SECRET=${secret}`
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
    inspect.policies?.find((policy) => policy.name === 'Courier Crow deploy')
      ?.serviceTokenIds
  ).toEqual([tokenNamed(inspect, `courier-crow deploy ${hostname}`).id])
  expect(await filesUnder(directory)).not.toContain(secret)

  const again = await Effect.runPromise(
    buildPlan(withShop, { appVersion, takeOver: false }).pipe(Effect.provide(layer))
  )

  expect(renderPlan(again, withShop)).toEqual(
    'No changes. Everything matches mail.config.ts.'
  )
})

test('apps get new credentials when the app moved to another hostname', async () => {
  const { apiCalls, calls, inspect, layer, run } = setup({
    api: {
      state: Option.some(deployedState(withShop, 'client-old')),
      version: Option.some(appVersion)
    },
    cloudflare: {
      ...settled,
      // The token was made for the old hostname; the application of this
      // one has no apps policy.
      serviceTokens: [
        { clientId: 'client-old', id: 'token-old', name: 'courier-crow app shop old.acme.dev' }
      ]
    }
  })
  const result = await Effect.runPromise(run(withShop))
  const token = tokenNamed(inspect, shopToken)

  expect(result.plan.appsMovedHostname).toEqual(['shop'])
  // The old token is named for the old hostname, so it goes too.
  expect(calls).toContain(
    [
      'Apps',
      `  ~ give shop new credentials (the app moved to ${hostname})`,
      '',
      'Access to the app',
      '  - delete the service token courier-crow app shop old.acme.dev'
    ].join('\n')
  )
  expect(
    [...(inspect.tokens?.values() ?? [])].map((candidate) => candidate.name)
  ).toEqual([shopToken])
  expect(apiCalls.appliedChanges.at(-1)).toEqual([
    { _tag: 'SetAppClient', clientId: token.clientId, name: 'shop' }
  ])
  expect(calls.slice(-5)).toEqual(credentialLines(token.clientId, `secret-${token.id}`))
  expect(
    inspect.policies?.find((policy) => policy.name === appsPolicyName)?.serviceTokenIds
  ).toEqual([token.id])

  const again = await Effect.runPromise(
    buildPlan(withShop, { appVersion, takeOver: false }).pipe(Effect.provide(layer))
  )

  expect(renderPlan(again, withShop)).toEqual('No changes. Everything matches mail.config.ts.')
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
        'Could not save the credentials of shop. Run deploy again. If it prints no credentials for shop, run bunx couriercrow rotate-app-secret shop.'
    })
  )
  expect(first.calls.some((line) => line.startsWith('  COURIER_CROW_CLIENT_SECRET'))).toEqual(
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
    'Apps\n  ~ create new credentials for shop (the last deploy did not finish)\n  - delete unused credentials of shop'
  )
  expect(fresh.id).not.toEqual(orphan.id)
  expect(second.calls.slice(second.calls.lastIndexOf('serviceTokens'))).toEqual([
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

test('unused app tokens are shown in the plan and deleted by a deploy that changes nothing else', async () => {
  const { calls, inspect, layer, run } = setup({
    api: {
      state: Option.some(deployedState(withShop, 'client-shop')),
      version: Option.some(appVersion)
    },
    cloudflare: {
      ...settled,
      appsPolicyTokenIds: ['token-shop', 'token-old'],
      serviceTokens: [
        { clientId: 'client-shop', id: 'token-shop', name: shopToken },
        { clientId: 'client-old', id: 'token-old', name: appTokenName('blog', hostname) },
        { clientId: 'client-x', id: 'token-x', name: 'courier-crow app blog other.dev' }
      ]
    }
  })

  await Effect.runPromise(run(withShop))

  // The token named for another hostname is left from a move, and goes too.
  expect(calls.find((line) => line.startsWith('Apps'))).toEqual(
    [
      'Apps',
      '  - delete unused credentials of blog',
      '',
      'Access to the app',
      '  - delete the service token courier-crow app blog other.dev'
    ].join('\n')
  )
  expect(calls).toContain('deleteServiceToken token-old')
  expect([...(inspect.tokens?.keys() ?? [])]).toEqual(['token-shop'])
  expect(
    inspect.policies?.find((policy) => policy.name === appsPolicyName)?.serviceTokenIds
  ).toEqual(['token-shop'])

  const again = await Effect.runPromise(
    buildPlan(withShop, { appVersion, takeOver: false }).pipe(Effect.provide(layer))
  )

  expect(renderPlan(again, withShop)).toEqual(
    'No changes. Everything matches mail.config.ts.'
  )
})

test('an app whose domain changed is planned as a move', async () => {
  const twoDomains: MailConfig = await Effect.runPromise(
    validateMailConfig({
      ...exampleConfig,
      apps: { shop: { domain: 'other.dev', senders: ['no-reply'], viewers: ['chris'] } },
      domains: {
        ...exampleConfig.domains,
        'other.dev': { mailboxes: {} }
      }
    })
  )
  const { layer } = setup({
    api: {
      state: Option.some(deployedState(withShop, 'client-shop')),
      version: Option.some(appVersion)
    },
    cloudflare: {
      ...settled,
      appsPolicyTokenIds: ['token-shop'],
      domains: {
        ...settled.domains,
        'other.dev': {
          catchAllPointsToWorker: true,
          routingEnabled: true,
          sendingOnboarded: true
        }
      },
      serviceTokens: [{ clientId: 'client-shop', id: 'token-shop', name: shopToken }]
    }
  })
  const plan = await Effect.runPromise(
    buildPlan(twoDomains, { appVersion, takeOver: false }).pipe(Effect.provide(layer))
  )

  expect(renderPlan(plan, twoDomains).split('\n\n').find((part) => part.startsWith('Apps'))).toEqual(
    'Apps\n  ~ move shop to other.dev\n  ~ change senders of shop'
  )
})

// The rotate command against the fakes.
function rotateWorld(
  terminal: TerminalFakeOptions,
  failures: {
    api?: Partial<MailboxApiFakeOptions>
    cloudflare?: Partial<CloudflareFakeOptions>
  } = {}
) {
  const calls: string[] = []
  const inspect: Partial<CloudflareFakeInspect> = {}
  const apiCalls: MailboxApiFakeCalls = { appliedChanges: [], log: calls, purged: [] }
  const layer = Layer.mergeAll(
    CloudflareFake(
      {
        ...settled,
        appsPolicyTokenIds: ['token-shop'],
        serviceTokens: [{ clientId: 'client-shop', id: 'token-shop', name: shopToken }],
        ...failures.cloudflare
      },
      calls,
      inspect
    ),
    MailboxApiFake(
      {
        state: Option.some(deployedState(withShop, 'client-shop')),
        version: Option.some(appVersion),
        ...failures.api
      },
      apiCalls
    ),
    TerminalFake(terminal, calls)
  )

  return {
    apiCalls,
    calls,
    inspect,
    // The client id the API has for shop now.
    shopClient: () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const state = yield* (yield* MailboxApi).currentState()

          return Option.getOrUndefined(state)?.apps.find((app) => app.name === 'shop')
            ?.clientId
        }).pipe(Effect.provide(layer))
      ),
    run: (name: string) =>
      rotateAppSecret(name, hostname).pipe(Effect.provide(layer))
  }
}

// The tokens the apps policy lets through.
function appsPolicyTokens(inspect: Partial<CloudflareFakeInspect>) {
  return inspect.policies?.find((policy) => policy.name === appsPolicyName)
    ?.serviceTokenIds
}

const cloudflareDown = new CloudflareError({ kind: 'other', message: 'Down.' })
const apiDown = new MailboxApiError({ message: 'Down.' })

test('a rotate that fails before the API uses the new token leaves the old secret working', async () => {
  for (const failures of [
    { cloudflare: { failures: { createServiceToken: cloudflareDown } } },
    { cloudflare: { failures: { updateAccessPolicy: cloudflareDown } } },
    { api: { applyFailureOnCall: { call: 1, error: apiDown } } }
  ]) {
    const world = rotateWorld({ answers: ['yes'] }, failures)
    const error = await Effect.runPromise(Effect.flip(world.run('shop')))

    expect({
      client: await world.shopClient(),
      printed: world.calls.some((line) => line.startsWith('  COURIER_CROW_CLIENT_SECRET')),
      stillAllowed: appsPolicyTokens(world.inspect)?.includes('token-shop')
    }).toEqual({ client: 'client-shop', printed: false, stillAllowed: true })
    expect(error.message).not.toEqual('')
  }

  const unsaved = rotateWorld(
    { answers: ['yes'] },
    { api: { applyFailureOnCall: { call: 1, error: apiDown } } }
  )

  expect((await Effect.runPromise(Effect.flip(unsaved.run('shop')))).message).toEqual(
    'Could not save the new secret of shop. The current secret still works. Run bunx couriercrow rotate-app-secret shop again.'
  )
})

test('a rotate whose save cannot be confirmed says so instead of saying the old secret works', async () => {
  for (const api of [
    // Refused, and the state cannot be read to check.
    {
      applyFailureOnCall: { call: 1, error: apiDown },
      currentStateFailureOnCall: { call: 2, error: apiDown }
    },
    // Applied, but the answer and the check were lost.
    {
      answerLostOnCall: { call: 1, error: apiDown },
      currentStateFailureOnCall: { call: 2, error: apiDown }
    }
  ]) {
    const world = rotateWorld({ answers: ['yes'] }, { api })
    const error = await Effect.runPromise(Effect.flip(world.run('shop')))

    expect(error.message).toEqual(
      'Could not confirm that the new credentials of shop were saved. If shop can no longer send, run bunx couriercrow rotate-app-secret shop again.'
    )
    expect(world.calls.some((line) => line.startsWith('  COURIER_CROW_CLIENT_SECRET'))).toEqual(false)
  }
})

test('a rotate whose save answer was lost prints the new secret', async () => {
  const world = rotateWorld(
    { answers: ['yes'] },
    { api: { answerLostOnCall: { call: 1, error: apiDown } } }
  )

  await Effect.runPromise(world.run('shop'))

  const fresh = tokenNamed(world.inspect, shopToken)

  expect(await world.shopClient()).toEqual(fresh.clientId)
  expect(world.calls).toContain(`  COURIER_CROW_CLIENT_SECRET=secret-${fresh.id}`)
})

test('a rotate whose clean-up fails prints the new secret and warns about the old one', async () => {
  for (const failures of [
    { cloudflare: { failuresOnCall: { updateAccessPolicy: { call: 2, error: cloudflareDown } } } },
    { cloudflare: { failures: { deleteServiceToken: cloudflareDown } } }
  ]) {
    const world = rotateWorld({ answers: ['yes'] }, failures)

    await Effect.runPromise(world.run('shop'))

    const fresh = [...(world.inspect.tokens?.values() ?? [])].find(
      (token) => token.id !== 'token-shop'
    )

    const last = world.calls.at(-1)

    expect({
      client: await world.shopClient(),
      last,
      printed: world.calls.includes(`  COURIER_CROW_CLIENT_SECRET=secret-${fresh?.id ?? ''}`)
    }).toEqual({
      client: fresh?.clientId,
      last: 'The old credentials of shop could not be deleted. They no longer work for sending. Run deploy to clean up.',
      printed: true
    })
  }
})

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
    ...credentialLines(fresh.clientId, `secret-${fresh.id}`),
    'accessPolicies application-0',
    'updateAccessPolicy application-0 policy-apps-seed',
    'deleteServiceToken token-shop'
  ])
  expect(appsPolicyTokens(inspect)).toEqual([fresh.id])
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
    'There is no app named blog in the deployed app. Add it to apps in mail.config.ts and run bunx couriercrow deploy.'
  )
})
