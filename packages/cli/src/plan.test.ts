import {
  desiredState,
  DomainName,
  EmailAddress,
  exampleConfig,
  planChanges,
  validateMailConfig
} from '@couriercrow/core'
import type { CurrentState, MailConfig } from '@couriercrow/core'
import { Effect, Layer, Option, Schema } from 'effect'
import { expect, test } from 'bun:test'

import { CloudflareError } from './cloudflare/cloudflare-client'
import { CloudflareFake } from './cloudflare/cloudflare-client.fake'
import type { CloudflareFakeOptions } from './cloudflare/cloudflare-client.fake'
import { DeployBlocked } from './cloudflare/cloudflare-state'
import { MailboxApiFake } from './mailbox-api.fake'
import type { MailboxApiFakeOptions } from './mailbox-api.fake'
import { appVersionFor } from './build-config'
import { buildPlan } from './plan'

// The build id of the bundle that plan compares with the running app.
const appVersion = '0.0.0-0123456789ab'

const config: MailConfig = await Effect.runPromise(
  validateMailConfig(exampleConfig)
)
const desired = desiredState(config)
const domain = Schema.decodeUnknownSync(DomainName)('acme.dev')
const chris = Schema.decodeUnknownSync(EmailAddress)('chris@example.com')
const sam = Schema.decodeUnknownSync(EmailAddress)('sam@example.com')

const deployed: CurrentState = {
  apps: [],
  domains: desired.domains,
  mailboxes: desired.mailboxes.map((mailbox) => ({
    ...mailbox,
    state: 'active' as const
  })),
  people: desired.people,
  seriesProvider: null
}

function layers(
  cloudflare: CloudflareFakeOptions,
  api: MailboxApiFakeOptions
) {
  return Layer.mergeAll(CloudflareFake(cloudflare), MailboxApiFake(api))
}

function plan(
  cloudflare: CloudflareFakeOptions,
  api: MailboxApiFakeOptions,
  takeOver = false
) {
  return Effect.runPromise(
    buildPlan(config, { appVersion, takeOver }).pipe(
      Effect.provide(layers(cloudflare, api))
    )
  )
}

function failure(
  cloudflare: CloudflareFakeOptions,
  api: MailboxApiFakeOptions,
  takeOver = false
) {
  return Effect.runPromise(
    buildPlan(config, { appVersion, takeOver }).pipe(
      Effect.flip,
      Effect.provide(layers(cloudflare, api))
    )
  )
}

const settledCloudflare: CloudflareFakeOptions = {
  accessPolicyEmails: [chris, sam],
  domains: {
    'acme.dev': {
      catchAllPointsToWorker: true,
      routingEnabled: true,
      sendingOnboarded: true
    }
  }
}

const settledApi: MailboxApiFakeOptions = {
  state: Option.some(deployed),
  version: Option.some(appVersion)
}

test('plans everything when nothing is deployed', async () => {
  expect(await plan({}, {})).toEqual({
    app: 'deploy',
    cloudflare: [
      { _tag: 'EnableRouting', domain },
      { _tag: 'SetCatchAll', domain },
      { _tag: 'OnboardSending', domain },
      { _tag: 'UpdateAccessPolicy', add: [chris, sam], remove: [] }
    ],
    appsWithoutCredentials: [],
    currentPeople: [],
    mail: planChanges(desired, {
      apps: [],
      domains: [],
      mailboxes: [],
      people: [],
      seriesProvider: null
    }),
    resources: [
      { _tag: 'Database', name: 'courier-crow', state: 'create' },
      { _tag: 'Bucket', name: 'courier-crow', state: 'create' },
      { _tag: 'AccessApplication', name: 'mail.acme.dev', state: 'create' }
    ]
  })
})

test('plans to use what exists and to replace a foreign Worker', async () => {
  const result = await plan(
    {
      accessApplications: {
        'mail.acme.dev': { audience: 'a', id: 'application-0' }
      },
      buckets: ['courier-crow'],
      databases: ['courier-crow'],
      workers: ['courier-crow']
    },
    { version: Option.some('0.0.0-old') }
  )

  expect(result.resources).toEqual([
    { _tag: 'Database', name: 'courier-crow', state: 'use' },
    { _tag: 'Bucket', name: 'courier-crow', state: 'use' },
    { _tag: 'AccessApplication', name: 'mail.acme.dev', state: 'use' }
  ])
})

test('plans SameSite=Lax only for a cookie that is none or empty, never over strict or a missing field', async () => {
  const withCookie = (cookie: string | null | undefined) =>
    plan(
      {
        ...settledCloudflare,
        accessApplicationCookies: { 'mail.acme.dev': cookie },
        accessApplications: {
          'mail.acme.dev': { audience: 'a', id: 'application-0' }
        }
      },
      settledApi
    )

  expect((await withCookie(null)).cloudflare).toEqual([
    {
      _tag: 'UpdateAccessApplication',
      applicationId: 'application-0',
      sameSiteCookie: null
    }
  ])
  expect((await withCookie('none')).cloudflare).toEqual([
    {
      _tag: 'UpdateAccessApplication',
      applicationId: 'application-0',
      sameSiteCookie: 'none'
    }
  ])
  expect((await withCookie('lax')).cloudflare).toEqual([])
  expect((await withCookie('strict')).cloudflare).toEqual([])
  expect((await withCookie(undefined)).cloudflare).toEqual([])
})

const foreignWorker =
  'A Worker named courier-crow already exists in this account and is not a Courier Crow app. Deploying would replace it. Run deploy with --take-over to replace it, or rename that Worker.'

test('blocks a Worker named mailbox that is not ours', async () => {
  expect(await failure({ workers: ['courier-crow'] }, {})).toEqual(
    new DeployBlocked({ message: foreignWorker })
  )
})

test('plans to replace a foreign Worker with --take-over', async () => {
  expect(
    (await plan({ workers: ['courier-crow'] }, {}, true)).resources.at(-1)
  ).toEqual({ _tag: 'Worker', name: 'courier-crow', state: 'replace' })
})

test('plans eight mail changes for the example config', async () => {
  expect((await plan({}, {})).mail.length).toEqual(8)
})

test('plans nothing when everything is in place', async () => {
  expect(await plan(settledCloudflare, settledApi)).toEqual({
    app: 'unchanged',
    cloudflare: [],
    appsWithoutCredentials: [],
    currentPeople: desired.people,
    mail: [],
    resources: []
  })
})

test('deploys the app when its version differs', async () => {
  expect(
    (await plan(settledCloudflare, { ...settledApi, version: Option.some('0.0.0-old') })).app
  ).toEqual('deploy')
})

test('shows a change of app.authenticationHost, which deploys the app', async () => {
  const withHost = await Effect.runPromise(
    validateMailConfig({
      ...exampleConfig,
      app: { ...exampleConfig.app, authenticationHost: 'mx.example.net' }
    })
  )
  const planFor = (target: MailConfig, running: string) =>
    Effect.runPromise(
      buildPlan(target, {
        appVersion: appVersionFor(appVersion, target.app),
        takeOver: false
      }).pipe(
        Effect.provide(
          layers(settledCloudflare, { ...settledApi, version: Option.some(running) })
        )
      )
    )
  const hostVersion = appVersionFor(appVersion, withHost.app)

  expect(
    await Promise.all([
      planFor(withHost, appVersion),
      planFor(config, hostVersion),
      planFor(withHost, hostVersion)
    ]).then((plans) =>
      plans.map((one) => ({ app: one.app, authenticationHost: one.authenticationHost }))
    )
  ).toEqual([
    { app: 'deploy', authenticationHost: { to: 'mx.example.net' } },
    { app: 'deploy', authenticationHost: { to: null } },
    { app: 'unchanged', authenticationHost: undefined }
  ])
})

test('adds and removes people in the access policy', async () => {
  const other = Schema.decodeUnknownSync(EmailAddress)('old@example.com')

  expect(
    (await plan({ ...settledCloudflare, accessPolicyEmails: [sam, other] }, settledApi))
      .cloudflare
  ).toEqual([{ _tag: 'UpdateAccessPolicy', add: [chris], remove: [other] }])
})

test('stops receiving mail for a domain that left the config', async () => {
  const old = Schema.decodeUnknownSync(DomainName)('old.dev')
  const result = await plan(
    {
      ...settledCloudflare,
      domains: {
        ...settledCloudflare.domains,
        'old.dev': { catchAllPointsToWorker: true }
      }
    },
    { ...settledApi, state: Option.some({ ...deployed, domains: [...deployed.domains, old] }) }
  )

  expect(result.cloudflare).toEqual([
    { _tag: 'RemoveCatchAll', domain: old },
    {
      _tag: 'UnsubscribeDelivery',
      domain: 'old.dev',
      subscriptionId: 'subscription-old.dev'
    }
  ])
  expect(result.mail).toEqual([{ _tag: 'RemoveDomain', domain: old }])
})

test('blocks a domain that is not a zone', async () => {
  expect(await failure({ domains: { 'acme.dev': { zoneId: null } } }, {})).toEqual(
    new DeployBlocked({
      message:
        'acme.dev is not a zone in this Cloudflare account. Add the domain to Cloudflare and point its nameservers there, then run deploy again.'
    })
  )
})

const existing: CloudflareFakeOptions = {
  domains: {
    'acme.dev': {
      foreignMxHosts: ['aspmx.l.google.com'],
      foreignRoutingRuleCount: 2
    }
  }
}

test('blocks a domain with an existing mail setup', async () => {
  expect(await failure(existing, {})).toEqual(
    new DeployBlocked({
      message:
        'acme.dev already has MX records pointing to aspmx.l.google.com and 2 Email Routing rules. Deploying would move incoming mail to Courier Crow and replace those rules. Run deploy with --take-over to continue.'
    })
  )
})

test('prints no control characters from an MX host', async () => {
  expect(
    (
      await failure(
        { domains: { 'acme.dev': { foreignMxHosts: ['a\x1b[2J‮.net'] } } },
        {}
      )
    ).message
  ).toContain('pointing to a?[2J?.net.')
})

test('blocks with only MX records', async () => {
  expect(
    await failure(
      {
        domains: {
          'acme.dev': { foreignMxHosts: ['a.example.net', 'b.example.net'] }
        }
      },
      {}
    )
  ).toEqual(
    new DeployBlocked({
      message:
        'acme.dev already has MX records pointing to a.example.net, b.example.net. Deploying would move incoming mail to Courier Crow. Run deploy with --take-over to continue.'
    })
  )
})

test('blocks with only routing rules', async () => {
  expect(
    await failure({ domains: { 'acme.dev': { foreignRoutingRuleCount: 2 } } }, {})
  ).toEqual(
    new DeployBlocked({
      message:
        'acme.dev already has 2 Email Routing rules. Deploying would replace those rules. Run deploy with --take-over to continue.'
    })
  )
})

test('blocks with one routing rule', async () => {
  expect(
    (await failure({ domains: { 'acme.dev': { foreignRoutingRuleCount: 1 } } }, {})).message
  ).toEqual(
    'acme.dev already has 1 Email Routing rule. Deploying would replace that rule. Run deploy with --take-over to continue.'
  )
})

test('plans an existing setup with --take-over', async () => {
  expect((await plan(existing, {}, true)).cloudflare).toEqual([
    {
      _tag: 'ReplaceMxRecords',
      domain,
      records: [{ host: 'aspmx.l.google.com', id: 'mx-acme.dev-0', priority: 10 }]
    },
    {
      _tag: 'RemoveRoutingRules',
      domain,
      rules: [
        { description: 'mail for rule-acme.dev-0', id: 'rule-acme.dev-0' },
        { description: 'mail for rule-acme.dev-1', id: 'rule-acme.dev-1' }
      ]
    },
    { _tag: 'EnableRouting', domain },
    { _tag: 'SetCatchAll', domain },
    { _tag: 'OnboardSending', domain },
    { _tag: 'UpdateAccessPolicy', add: [chris, sam], remove: [] }
  ])
})

test('explains a permission error', async () => {
  expect(
    await failure(
      { failure: new CloudflareError({ kind: 'forbidden', message: 'HTTP 403' }) },
      {}
    )
  ).toEqual(
    new CloudflareError({
      kind: 'forbidden',
      message:
        'The Cloudflare API token is missing a permission for acme.dev. It needs Zone > Workers Routes > Edit, Zone > DNS > Edit, Zone > Email Routing Rules > Edit, Zone > Zone Settings > Edit, Account > Email Sending > Edit. Update the token and run again.'
    })
  )
})

test('explains a permission error on the Access reads', async () => {
  expect(
    await failure(
      {
        accessFailure: new CloudflareError({
          kind: 'forbidden',
          message: 'HTTP 403'
        }),
        domains: settledCloudflare.domains ?? {}
      },
      settledApi
    )
  ).toEqual(
    new CloudflareError({
      kind: 'forbidden',
      message:
        'The Cloudflare API token cannot manage Access applications in this account. Add the permission Account > Zero Trust > Edit to the token and run deploy again.'
    })
  )
})

test('passes an unauthorized token error on unchanged', async () => {
  const error = new CloudflareError({
    kind: 'unauthorized',
    message:
      'Cloudflare rejected the API token. Check CLOUDFLARE_API_TOKEN, or create a new token under My Profile > API Tokens.'
  })

  expect(await failure({ failure: error }, {})).toEqual(error)
})

test('carries the current people so a removal can show the name', async () => {
  const result = await plan(
    settledCloudflare,
    {
      ...settledApi,
      state: Option.some({
        ...deployed,
        people: [
          ...deployed.people,
          { email: Schema.decodeUnknownSync(EmailAddress)('old@example.com'), name: 'Old' }
        ]
      })
    }
  )

  expect(result.currentPeople.map((person) => person.name)).toEqual([
    'Chris',
    'Sam',
    'Old'
  ])
})

test('passes other Cloudflare errors on', async () => {
  const error = new CloudflareError({ kind: 'other', message: 'Try again.' })

  expect(await failure({ failure: error }, {})).toEqual(error)
})

const subscribed = { domain: 'acme.dev', id: 'subscription-1' }

test('plans the queue for delivery problems and the subscriptions that are missing', async () => {
  const old = { domain: 'old.dev', id: 'subscription-old' }
  const changesWith = async (options: CloudflareFakeOptions) =>
    (await plan({ ...settledCloudflare, ...options }, settledApi)).cloudflare

  expect(
    await Promise.all([
      changesWith({ deliveryQueue: 'missing' }),
      changesWith({ deliveryQueue: 'unread' }),
      changesWith({ deliveryQueue: 'unread', deliverySubscriptions: [subscribed] }),
      changesWith({ deliverySubscriptions: [] }),
      changesWith({ deliverySubscriptions: [subscribed] }),
      changesWith({ deliverySubscriptions: [old, subscribed] })
    ])
  ).toEqual([
    [{ _tag: 'ConnectDeliveryQueue' }, { _tag: 'SubscribeDelivery', domain }],
    [{ _tag: 'ConnectDeliveryQueue' }, { _tag: 'SubscribeDelivery', domain }],
    [{ _tag: 'ConnectDeliveryQueue' }],
    [{ _tag: 'SubscribeDelivery', domain }],
    [],
    [{ _tag: 'UnsubscribeDelivery', domain: 'old.dev', subscriptionId: 'subscription-old' }]
  ])
})

test('plans the queue last, also for a domain whose sending is set up in the same plan', async () => {
  expect((await plan({ deliveryQueue: 'missing' }, {})).cloudflare).toEqual([
    { _tag: 'EnableRouting', domain },
    { _tag: 'SetCatchAll', domain },
    { _tag: 'OnboardSending', domain },
    { _tag: 'UpdateAccessPolicy', add: [chris, sam], remove: [] },
    { _tag: 'ConnectDeliveryQueue' },
    { _tag: 'SubscribeDelivery', domain }
  ])
})

test('a queue that cannot be used is a note and never a change', async () => {
  const forbidden = new CloudflareError({ kind: 'forbidden', message: 'HTTP 403' })
  const other = new CloudflareError({ kind: 'other', message: 'HTTP 500' })
  const notPermitted =
    'Delivery problems will not be shown: the Cloudflare API token cannot manage queues. Add the permission Account > Queues > Edit to the token and run deploy again.'
  const notRead =
    'Delivery problems could not be checked: Cloudflare did not list the queues. Mail works. Run deploy again to retry.'
  const cases: [CloudflareFakeOptions, string][] = [
    [{ failures: { findQueue: forbidden } }, notPermitted],
    [{ failures: { findQueue: other } }, notRead],
    [{ failures: { deliverySubscriptions: forbidden } }, notPermitted],
    [{ deliveryQueue: 'unread', failures: { deliverySubscriptions: other } }, notRead],
    [
      { deliveryQueue: 'foreign' },
      'Delivery problems will not be shown: another program reads the queue courier-crow. Remove its consumer in the Cloudflare dashboard and run deploy again.'
    ]
  ]

  for (const [options, deliveryProblemsNote] of cases) {
    expect(await plan({ ...settledCloudflare, ...options }, settledApi)).toEqual({
      app: 'unchanged',
      appsWithoutCredentials: [],
      cloudflare: [],
      currentPeople: desired.people,
      deliveryProblemsNote,
      mail: [],
      resources: []
    })
  }
})
