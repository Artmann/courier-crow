import { rm } from 'node:fs/promises'

import { desiredState, EmailAddress, exampleConfig, validateMailConfig } from '@couriercrow/core'
import type { CurrentState, MailConfig } from '@couriercrow/core'
import { Effect, Option, Schema } from 'effect'
import { afterEach, beforeEach, expect, test } from 'bun:test'

import type { CloudflareFakeOptions } from './cloudflare/cloudflare-client.fake'
import {
  appVersion,
  hostname,
  prepareDirectory,
  setup as worldSetup
} from './deploy-world'
import type { World } from './deploy-world'
import { buildPlan } from './plan'
import { renderPlan } from './render'

const email = Schema.decodeUnknownSync(EmailAddress)
const chris = email('chris@example.com')
const sam = email('sam@example.com')

const shopApp = { domain: 'acme.dev', senders: ['no-reply', 'hello'], viewers: ['chris'] }

const withShop: MailConfig = await Effect.runPromise(
  validateMailConfig({ ...exampleConfig, apps: { shop: shopApp } })
)
const withSeries: MailConfig = await Effect.runPromise(
  validateMailConfig({
    ...exampleConfig,
    apps: { shop: { ...shopApp, series: { from: 'hello', postalAddress: 'Acme, 1 Main St, Dublin' } } },
    series: { provider: 'resend' }
  })
)

const unsubscribeDomain = `${hostname}/u/*`
const secretWarning =
  'Series for shop will not send until you run bunx couriercrow set-secret RESEND_API_KEY.'

let directory = ''
let bundleDirectory = ''

beforeEach(async () => {
  ;({ bundleDirectory, directory } = await prepareDirectory())
})

afterEach(async () => {
  await rm(directory, { force: true, recursive: true })
})

function setup(world: Partial<World> = {}) {
  return worldSetup({ bundleDirectory, directory, logTerminal: true, ...world })
}

function deployedState(config: MailConfig): CurrentState {
  const desired = desiredState(config)

  return {
    apps: desired.apps.map((app) => ({ ...app, clientId: 'client-shop' })),
    domains: desired.domains,
    mailboxes: desired.mailboxes.map((mailbox) => ({ ...mailbox, state: 'active' as const })),
    people: desired.people,
    seriesProvider: desired.seriesProvider
  }
}

// A deployed app at the current version with shop's token, everything set up
// in Cloudflare.
const settled: CloudflareFakeOptions = {
  accessApplications: { [hostname]: { audience: 'audience', id: 'application-0' } },
  accessPolicyEmails: [chris, sam],
  appsPolicyTokenIds: ['token-shop'],
  domains: {
    'acme.dev': { catchAllPointsToWorker: true, routingEnabled: true, sendingOnboarded: true }
  },
  serviceTokens: [{ clientId: 'client-shop', id: 'token-shop', name: `courier-crow app shop ${hostname}` }]
}

test('adding series opens the unsubscribe page to everyone, then sets the series, and warns about the key', async () => {
  const { calls, entries, inspect, layer, run } = setup({
    api: { state: Option.some(deployedState(withShop)), version: Option.some(appVersion) },
    cloudflare: settled
  })
  const result = await Effect.runPromise(run(withSeries))
  const plan = calls.find((line) => line.startsWith('Apps\n'))

  expect(plan).toEqual(
    [
      'Apps',
      '  + send series through Resend',
      '  ~ shop sends series from hello@acme.dev, with "Acme, 1 Main St, Dublin" in the footer',
      '',
      'Access to the app',
      `  + open the unsubscribe page at ${hostname}/u/ to everyone`
    ].join('\n')
  )
  expect(
    calls.filter(
      (line) =>
        line.includes(unsubscribeDomain) ||
        line === 'unsubscribeApplications' ||
        line.startsWith('createUnsubscribeApplication') ||
        line.includes('Courier Crow unsubscribe') ||
        line.startsWith('applyChanges')
    )
  ).toEqual([
    'unsubscribeApplications',
    `createUnsubscribeApplication ${hostname}`,
    'createAccessPolicy application-1 Courier Crow unsubscribe',
    'applyChanges 2'
  ])
  expect(inspect.policies?.find((policy) => policy.name === 'Courier Crow unsubscribe')).toEqual({
    applicationId: 'application-1',
    decision: 'bypass',
    id: expect.any(String),
    include: [{ _tag: 'Everyone' }],
    name: 'Courier Crow unsubscribe',
    serviceTokenIds: []
  })
  expect(result.warnings).toEqual([secretWarning])
  expect(entries.filter((entry) => entry.stream === 'stderr')).toEqual([
    { stream: 'stderr', text: secretWarning }
  ])

  const again = await Effect.runPromise(
    buildPlan(withSeries, { appVersion, takeOver: false }).pipe(Effect.provide(layer))
  )

  expect(renderPlan(again, withSeries)).toEqual('No changes. Everything matches mail.config.ts.')
})

test('no warning when the key is set, and none when nothing changes', async () => {
  const { entries, run } = setup({
    api: {
      seriesProviderKey: true,
      state: Option.some(deployedState(withShop)),
      version: Option.some(appVersion)
    },
    cloudflare: settled
  })
  const result = await Effect.runPromise(run(withSeries))

  expect(result.warnings).toEqual([])
  expect(entries.filter((entry) => entry.stream === 'stderr')).toEqual([])
})

test('a deploy with nothing to change still warns when the key is missing', async () => {
  const { entries, run } = setup({
    api: { state: Option.some(deployedState(withSeries)), version: Option.some(appVersion) },
    cloudflare: {
      ...settled,
      accessApplications: {
        ...settled.accessApplications,
        [unsubscribeDomain]: { audience: 'audience-u', id: 'application-u' }
      },
      unsubscribePolicyApplicationIds: ['application-u']
    }
  })
  const result = await Effect.runPromise(run(withSeries))

  expect(result.applied).toEqual(false)
  expect(entries.filter((entry) => entry.stream === 'stderr')).toEqual([
    { stream: 'stderr', text: secretWarning }
  ])
})

test('removing the last series closes the unsubscribe page', async () => {
  const { calls, inspect, layer, run } = setup({
    api: {
      seriesProviderKey: true,
      state: Option.some(deployedState(withSeries)),
      version: Option.some(appVersion)
    },
    cloudflare: {
      ...settled,
      accessApplications: {
        ...settled.accessApplications,
        [unsubscribeDomain]: { audience: 'audience-u', id: 'application-u' }
      },
      unsubscribePolicyApplicationIds: ['application-u']
    }
  })

  await Effect.runPromise(run(withShop))

  expect(calls).toContain(
    [
      'Apps',
      '  - stop sending series (no provider is set up)',
      '  - stop series of shop (enrolments left stop sending)',
      '',
      'Access to the app',
      `  - close the unsubscribe page at ${hostname}/u/`
    ].join('\n')
  )
  expect(calls.filter((line) => line.startsWith('deleteAccessApplication'))).toEqual([
    'deleteAccessApplication application-u'
  ])
  expect(inspect.applications?.has(unsubscribeDomain)).toEqual(false)
  expect(inspect.policies?.some((policy) => policy.name === 'Courier Crow unsubscribe')).toEqual(false)

  const again = await Effect.runPromise(
    buildPlan(withShop, { appVersion, takeOver: false }).pipe(Effect.provide(layer))
  )

  expect(renderPlan(again, withShop)).toEqual('No changes. Everything matches mail.config.ts.')
})

test('the unsubscribe page stays open while mail already sent links to it, and closes after', async () => {
  const until = '2099-01-01T00:00:00.000Z'
  const world = (neededUntil: string | null) =>
    setup({
      api: {
        seriesProviderKey: true,
        state: Option.some({
          ...deployedState(withShop),
          hasEnrollments: true,
          unsubscribePageNeededUntil: neededUntil
        }),
        version: Option.some(appVersion)
      },
      cloudflare: {
        ...settled,
        accessApplications: {
          ...settled.accessApplications,
          [unsubscribeDomain]: { audience: 'audience-u', id: 'application-u' }
        },
        unsubscribePolicyApplicationIds: ['application-u']
      }
    })
  const open = world(until)
  const result = await Effect.runPromise(open.run(withShop))

  expect(result.applied).toEqual(false)
  expect(open.calls).toContain(
    [
      'Access to the app',
      `  ~ keep the unsubscribe page open until 2099-01-01 (mail already sent links to it)`
    ].join('\n')
  )
  expect(open.calls.some((line) => line.startsWith('deleteAccessApplication'))).toEqual(false)

  // Once that date has passed, the page closes, even with no app that has
  // series.
  const closing = world(null)

  await Effect.runPromise(closing.run(withShop))

  expect(closing.calls.filter((line) => line.startsWith('deleteAccessApplication'))).toEqual([
    'deleteAccessApplication application-u'
  ])
})

test('an unsubscribe application without its bypass policy gets the policy, not a second application', async () => {
  const { calls, run } = setup({
    api: {
      seriesProviderKey: true,
      state: Option.some(deployedState(withSeries)),
      version: Option.some(appVersion)
    },
    cloudflare: {
      ...settled,
      accessApplications: {
        ...settled.accessApplications,
        [unsubscribeDomain]: { audience: 'audience-u', id: 'application-u' }
      }
    }
  })

  await Effect.runPromise(run(withSeries))

  expect(calls).toContain(
    ['Access to the app', `  + open the unsubscribe page at ${hostname}/u/ to everyone`].join('\n')
  )
  expect(
    calls.filter(
      (line) =>
        line.startsWith('createUnsubscribeApplication') || line.includes('Courier Crow unsubscribe')
    )
  ).toEqual(['createAccessPolicy application-u Courier Crow unsubscribe'])
})

test('an unsubscribe application Cloudflare made for more than the path is deleted, and nothing is opened', async () => {
  const { calls, inspect, run } = setup({
    api: {
      seriesProviderKey: true,
      state: Option.some(deployedState(withShop)),
      version: Option.some(appVersion)
    },
    cloudflare: { ...settled, createdUnsubscribeDomain: `${hostname}/*` }
  })
  const error = await Effect.runPromise(Effect.flip(run(withSeries)))

  expect(error.message).toEqual(
    `Cloudflare did not create the unsubscribe page as a path-only application (got ${hostname}/*). Nothing was opened. This needs a fix in Courier Crow; series can still unsubscribe by mail.`
  )
  expect(inspect.applications?.has(`${hostname}/*`)).toEqual(false)
  expect(inspect.policies?.some((policy) => policy.name === 'Courier Crow unsubscribe')).toEqual(false)
  expect(calls.filter((line) => line.startsWith('createAccessPolicy'))).toEqual([])
})

test('no bypass goes on an unsubscribe application whose destinations or domains cover more than the path', async () => {
  for (const fields of [
    {
      destinations: [
        { type: 'public', uri: unsubscribeDomain },
        { type: 'public', uri: `${hostname}/*` }
      ]
    },
    { self_hosted_domains: [unsubscribeDomain, `${hostname}/api/*`] }
  ]) {
    const { calls, run } = setup({
      api: {
        seriesProviderKey: true,
        state: Option.some(deployedState(withSeries)),
        version: Option.some(appVersion)
      },
      cloudflare: {
        ...settled,
        accessApplicationFields: { [unsubscribeDomain]: fields },
        accessApplications: {
          ...settled.accessApplications,
          [unsubscribeDomain]: { audience: 'audience-u', id: 'application-u' }
        }
      }
    })
    const error = await Effect.runPromise(Effect.flip(run(withSeries)))

    expect({
      message: error.message.startsWith(
        'Cloudflare did not create the unsubscribe page as a path-only application'
      ),
      policies: calls.filter((line) => line.startsWith('createAccessPolicy'))
    }).toEqual({ message: true, policies: [] })
  }
})

test('an unsubscribe application with exactly the path in its destinations and domains gets the bypass', async () => {
  const { calls, run } = setup({
    api: {
      seriesProviderKey: true,
      state: Option.some(deployedState(withSeries)),
      version: Option.some(appVersion)
    },
    cloudflare: {
      ...settled,
      accessApplicationFields: {
        [unsubscribeDomain]: {
          destinations: [{ type: 'public', uri: unsubscribeDomain }],
          self_hosted_domains: [unsubscribeDomain]
        }
      },
      accessApplications: {
        ...settled.accessApplications,
        [unsubscribeDomain]: { audience: 'audience-u', id: 'application-u' }
      }
    }
  })

  await Effect.runPromise(run(withSeries))

  expect(calls.filter((line) => line.startsWith('createAccessPolicy'))).toEqual([
    'createAccessPolicy application-u Courier Crow unsubscribe'
  ])
})

test('an open unsubscribe page whose application covers more than the path loses its bypass, and deploy fails', async () => {
  const { calls, inspect, run } = setup({
    api: {
      seriesProviderKey: true,
      state: Option.some(deployedState(withSeries)),
      version: Option.some(appVersion)
    },
    cloudflare: {
      ...settled,
      accessApplicationFields: {
        [unsubscribeDomain]: { self_hosted_domains: [unsubscribeDomain, `${hostname}/api/*`] }
      },
      accessApplications: {
        ...settled.accessApplications,
        [unsubscribeDomain]: { audience: 'audience-u', id: 'application-u' }
      },
      unsubscribePolicyApplicationIds: ['application-u']
    },
    logTerminal: true
  })

  const error = await Effect.runPromise(Effect.flip(run(withSeries)))

  expect({
    bypass: inspect.policies?.filter((policy) => policy.decision === 'bypass'),
    message: error.message,
    plan: calls.find((line) => line.startsWith('Access to the app\n'))
  }).toEqual({
    bypass: [],
    message:
      'The unsubscribe page application covered more than /u/. Its open-to-everyone rule was removed. Run deploy again to recreate it.',
    plan: [
      'Access to the app',
      `  - remove the open-to-everyone rule of the unsubscribe page at ${hostname}/u/ (its application covers ${unsubscribeDomain}, ${hostname}/api/*)`
    ].join('\n')
  })
})

test('an open unsubscribe page whose application covers exactly the path is left alone', async () => {
  const { calls, run } = setup({
    api: {
      seriesProviderKey: true,
      state: Option.some(deployedState(withSeries)),
      version: Option.some(appVersion)
    },
    cloudflare: {
      ...settled,
      accessApplications: {
        ...settled.accessApplications,
        [unsubscribeDomain]: { audience: 'audience-u', id: 'application-u' }
      },
      unsubscribePolicyApplicationIds: ['application-u']
    },
    logTerminal: true
  })

  const result = await Effect.runPromise(run(withSeries))

  expect({
    applied: result.applied,
    deleted: calls.filter((line) => line.startsWith('deleteAccessPolicy')),
    noChanges: calls.includes('No changes. Everything matches mail.config.ts.')
  }).toEqual({ applied: false, deleted: [], noChanges: true })
})

test('an unsubscribe application removed in Cloudflare while deploying says to run deploy again', async () => {
  let removeApplication = () => undefined as void
  const { inspect, run } = setup({
    api: {
      seriesProviderKey: true,
      state: Option.some(deployedState(withSeries)),
      version: Option.some(appVersion)
    },
    cloudflare: {
      ...settled,
      accessApplications: {
        ...settled.accessApplications,
        [unsubscribeDomain]: { audience: 'audience-u', id: 'application-u' }
      }
    },
    terminal: {
      answers: ['yes'],
      onAsk: () => {
        removeApplication()
      }
    }
  })

  removeApplication = () => {
    inspect.applications?.delete(unsubscribeDomain)
  }

  const error = await Effect.runPromise(Effect.flip(run(withSeries, { yes: false })))

  expect(error.message).toEqual(
    'The unsubscribe page application was removed in Cloudflare while deploying. Run deploy again.'
  )
})

test('after a hostname change the old unsubscribe page is closed', async () => {
  const { calls, inspect, run } = setup({
    api: {
      seriesProviderKey: true,
      state: Option.some(deployedState(withSeries)),
      version: Option.some(appVersion)
    },
    cloudflare: {
      ...settled,
      accessApplications: {
        ...settled.accessApplications,
        [unsubscribeDomain]: { audience: 'audience-u', id: 'application-u' },
        'old.acme.dev/u/*': { audience: 'audience-old', id: 'application-old' }
      },
      unsubscribePolicyApplicationIds: ['application-u', 'application-old']
    }
  })

  await Effect.runPromise(run(withSeries))

  expect(calls).toContain(['Access to the app', '  - close the unsubscribe page at old.acme.dev/u/'].join('\n'))
  expect(calls.filter((line) => line.startsWith('deleteAccessApplication'))).toEqual([
    'deleteAccessApplication application-old'
  ])
  expect([...(inspect.applications?.keys() ?? [])].sort()).toEqual([hostname, unsubscribeDomain].sort())
})

test('a deployment without series never looks for the unsubscribe application', async () => {
  const { calls, run } = setup({
    api: { state: Option.some(deployedState(withShop)), version: Option.some(appVersion) },
    cloudflare: settled
  })

  await Effect.runPromise(run(withShop))

  expect(calls.some((line) => line.includes('/u/'))).toEqual(false)
})
