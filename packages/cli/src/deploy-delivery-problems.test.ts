import { rm } from 'node:fs/promises'

import { desiredState, exampleConfig, validateMailConfig } from '@couriercrow/core'
import { Effect, Option } from 'effect'
import { afterEach, beforeEach, expect, test } from 'bun:test'

import { CloudflareError } from './cloudflare/cloudflare-client'
import type { CloudflareFakeOptions } from './cloudflare/cloudflare-client.fake'
import { appVersion, prepareDirectory, setup as worldSetup } from './deploy-world'
import type { World } from './deploy-world'

const config = await Effect.runPromise(validateMailConfig(exampleConfig))
const desired = desiredState(config)
let directory = ''

beforeEach(async () => {
  ;({ directory } = await prepareDirectory())
})

afterEach(async () => {
  await rm(directory, { force: true, recursive: true })
})

const forbidden = new CloudflareError({ kind: 'forbidden', message: 'HTTP 403' })
const boom = new CloudflareError({ kind: 'other', message: 'Boom.' })

const notPermitted =
  'Delivery problems will not be shown: the Cloudflare API token cannot manage queues. Add the permission Account > Queues > Edit to the token and run deploy again.'

// An app that is up to date, but for its queue.
const settled = (cloudflare: CloudflareFakeOptions): Partial<World> => ({
  api: {
    state: Option.some({
      apps: [],
      domains: desired.domains,
      mailboxes: desired.mailboxes.map((mailbox) => ({ ...mailbox, state: 'active' as const })),
      people: desired.people,
      seriesProvider: null
    }),
    version: Option.some(appVersion)
  },
  cloudflare: {
    accessPolicyEmails: desired.people.map((person) => person.email),
    domains: {
      'acme.dev': { catchAllPointsToWorker: true, routingEnabled: true, sendingOnboarded: true }
    },
    ...cloudflare
  }
})

const queueCall =
  /^(?:wrangler deploy|createQueue|connectDeliveryQueue|deleteDeliverySubscription|subscribeDelivery)/

async function deployWith(world: Partial<World>) {
  const { calls, lines, run } = worldSetup({ directory, ...world })
  const result = await Effect.runPromise(run(config))

  return {
    applied: result.applied,
    calls: calls
      .filter((call) => queueCall.test(call))
      .map((call) => (call.startsWith('wrangler deploy') ? 'wrangler deploy' : call)),
    lines,
    warnings: result.warnings
  }
}

test('a first deploy connects the queue after the Worker and subscribes the domain', async () => {
  const result = await deployWith({ cloudflare: { deliveryQueue: 'missing' } })

  expect({ calls: result.calls, warnings: result.warnings }).toEqual({
    calls: [
      'wrangler deploy',
      'createQueue courier-crow',
      'connectDeliveryQueue queue-courier-crow',
      'subscribeDelivery acme.dev queue-courier-crow'
    ],
    warnings: []
  })
  expect(result.lines).toContain(
    'Delivery problems for acme.dev are reported from now on. It can take about 10 minutes before the first ones show.'
  )
})

test('a deploy that stopped halfway is finished with the queue that is there', async () => {
  const unread = await deployWith(settled({ deliveryQueue: 'unread' }))
  const unsubscribed = await deployWith(settled({ deliverySubscriptions: [] }))

  expect([unread.calls, unsubscribed.calls]).toEqual([
    [
      'connectDeliveryQueue queue-courier-crow',
      'subscribeDelivery acme.dev queue-courier-crow'
    ],
    ['subscribeDelivery acme.dev queue-courier-crow']
  ])
})

test('a queue that cannot be set up is one warning, and the deploy finishes', async () => {
  const notCreated =
    'The queue for delivery problems could not be created. Mail works, but bounces will not be shown. Run deploy again to retry.'
  const notConnected =
    'The Courier Crow app could not be connected to the queue for delivery problems. Mail works, but bounces will not be shown. Run deploy again to retry.'
  const create = 'createQueue courier-crow'
  const connect = 'connectDeliveryQueue queue-courier-crow'
  const cases: [Record<string, CloudflareError>, string[], string][] = [
    [{ createQueue: boom }, [create], notCreated],
    [{ createQueue: forbidden }, [create], notPermitted],
    [{ connectDeliveryQueue: boom }, [create, connect], notConnected],
    [
      { subscribeDelivery: boom },
      [create, connect, 'subscribeDelivery acme.dev queue-courier-crow'],
      'Delivery problems will not be shown for acme.dev: Cloudflare did not accept the subscription. Mail works. Run deploy again to retry.'
    ]
  ]

  for (const [failures, calls, warning] of cases) {
    const result = await deployWith(settled({ deliveryQueue: 'missing', failures }))

    expect({ applied: result.applied, calls: result.calls, warnings: result.warnings }).toEqual({
      applied: true,
      calls,
      warnings: [warning]
    })
    expect(result.lines.at(-1)).toEqual('Deploy finished.')
  }
})

// The plan reads the domain and the queue once, and applying it reads them
// again.
test('a read that fails while the queue is set up does not stop the deploy', async () => {
  const world = settled({ deliverySubscriptions: [] })
  const domainFails = await deployWith({
    ...world,
    cloudflare: { ...world.cloudflare, failuresOnCall: { domainSetup: { call: 2, error: boom } } },
    options: { skipChecks: true }
  })
  const queueFails = await deployWith({
    ...world,
    cloudflare: { ...world.cloudflare, failuresOnCall: { findQueue: { call: 2, error: boom } } }
  })

  expect([domainFails.warnings.slice(1), queueFails.warnings]).toEqual([
    [
      'Delivery problems will not be shown for acme.dev: Cloudflare did not accept the subscription. Mail works. Run deploy again to retry.'
    ],
    [
      'Delivery problems could not be checked: Cloudflare did not list the queues. Mail works. Run deploy again to retry.'
    ]
  ])
})

test('a domain that left the config loses its subscription; a failure is a warning', async () => {
  const deliverySubscriptions = [
    { domain: 'acme.dev', id: 'subscription-1' },
    { domain: 'old.dev', id: 'subscription-old' }
  ]
  const gone = new CloudflareError({ kind: 'notFound', message: 'HTTP 404' })
  const results = await Promise.all(
    [undefined, gone, boom].map((error) =>
      deployWith(
        settled({
          deliverySubscriptions,
          ...(error === undefined ? {} : { failures: { deleteDeliverySubscription: error } })
        })
      )
    )
  )

  expect(results.map(({ calls, warnings }) => ({ calls, warnings }))).toEqual([
    { calls: ['deleteDeliverySubscription subscription-old'], warnings: [] },
    { calls: ['deleteDeliverySubscription subscription-old'], warnings: [] },
    {
      calls: ['deleteDeliverySubscription subscription-old'],
      warnings: [
        'Cloudflare still reports delivery problems for old.dev. Run deploy again to remove the subscription.'
      ]
    }
  ])
})

test('a domain without sending is not subscribed, and only the sending is warned about', async () => {
  const result = await deployWith({
    cloudflare: { deliveryQueue: 'missing', failures: { onboardSending: boom } }
  })

  expect({ calls: result.calls, warnings: result.warnings }).toEqual({
    calls: [
      'wrangler deploy',
      'createQueue courier-crow',
      'connectDeliveryQueue queue-courier-crow'
    ],
    warnings: [
      'Sending is not set up for acme.dev yet. Receiving works. Finish the step at https://dash.cloudflare.com/acct/acme.dev/email/sending, then run deploy again.'
    ]
  })
})

test('a token that may not use queues changes nothing and needs no --yes', async () => {
  const result = await deployWith({
    ...settled({ failures: { findQueue: forbidden }, forbiddenAreas: ['queues'] }),
    options: { yes: false },
    terminal: { stdinIsTerminal: false, stdoutIsTerminal: false }
  })

  expect(result).toEqual({
    applied: false,
    calls: [],
    lines: [`No changes. Everything matches mail.config.ts.\n\n! ${notPermitted}`],
    warnings: []
  })
})
