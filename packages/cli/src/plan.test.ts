import {
  desiredState,
  DomainName,
  EmailAddress,
  exampleConfig,
  planChanges,
  validateMailConfig
} from '@mailbox/core'
import type { CurrentState, MailConfig } from '@mailbox/core'
import { Effect, Layer, Option, Schema } from 'effect'
import { expect, test } from 'bun:test'

import { CloudflareError, CloudflareFake } from './cloudflare/cloudflare-client'
import type { CloudflareFakeOptions } from './cloudflare/cloudflare-client'
import { DeployBlocked } from './cloudflare/cloudflare-state'
import { MailboxApiFake } from './mailbox-api'
import type { MailboxApiFakeOptions } from './mailbox-api'
import packageJson from '../package.json'
import { buildPlan } from './plan'

const config: MailConfig = await Effect.runPromise(
  validateMailConfig(exampleConfig)
)
const desired = desiredState(config)
const domain = Schema.decodeUnknownSync(DomainName)('acme.dev')
const chris = Schema.decodeUnknownSync(EmailAddress)('chris@example.com')
const sam = Schema.decodeUnknownSync(EmailAddress)('sam@example.com')

const deployed: CurrentState = {
  domains: desired.domains,
  mailboxes: desired.mailboxes.map((mailbox) => ({
    ...mailbox,
    state: 'active' as const
  })),
  people: desired.people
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
    buildPlan(config, { takeOver }).pipe(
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
    buildPlan(config, { takeOver }).pipe(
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
  version: Option.some(packageJson.version)
}

test('plans everything when nothing is deployed', async () => {
  expect(await plan({}, {})).toEqual({
    app: 'deploy',
    cloudflare: [
      { _tag: 'EnableRouting', domain },
      { _tag: 'OnboardSending', domain },
      { _tag: 'SetCatchAll', domain },
      { _tag: 'UpdateAccessPolicy', add: [chris, sam], remove: [] }
    ],
    mail: planChanges(desired, { domains: [], mailboxes: [], people: [] })
  })
})

test('plans eight mail changes for the example config', async () => {
  expect((await plan({}, {})).mail.length).toEqual(8)
})

test('plans nothing when everything is in place', async () => {
  expect(await plan(settledCloudflare, settledApi)).toEqual({
    app: 'unchanged',
    cloudflare: [],
    mail: []
  })
})

test('deploys the app when its version differs', async () => {
  expect(
    (await plan(settledCloudflare, { ...settledApi, version: Option.some('0.0.0-old') })).app
  ).toEqual('deploy')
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

  expect(result.cloudflare).toEqual([{ _tag: 'RemoveCatchAll', domain: old }])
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
        'acme.dev already has MX records pointing to aspmx.l.google.com and 2 Email Routing rules. Deploying would move incoming mail to Mailbox and replace those rules. Run deploy with --take-over to continue.'
    })
  )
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
        'acme.dev already has MX records pointing to a.example.net, b.example.net. Deploying would move incoming mail to Mailbox. Run deploy with --take-over to continue.'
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
  expect((await plan(existing, {}, true)).cloudflare[0]).toEqual({
    _tag: 'EnableRouting',
    domain
  })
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
        'The Cloudflare API token cannot edit Email Routing for acme.dev. Create a token with Zone > Email Routing Rules > Edit and Email Sending > Edit, and set CLOUDFLARE_API_TOKEN.'
    })
  )
})

test('passes other Cloudflare errors on', async () => {
  const error = new CloudflareError({ kind: 'other', message: 'Try again.' })

  expect(await failure({ failure: error }, {})).toEqual(error)
})
