import { ConfigError, exampleConfig, validateMailConfig } from '@couriercrow/core'
import type { MailConfig } from '@couriercrow/core'
import { Effect, Layer, Option, Result } from 'effect'
import { expect, test } from 'bun:test'

import { parseArguments } from './bin'
import { CloudflareError } from './cloudflare/cloudflare-client'
import { CloudflareFake } from './cloudflare/cloudflare-client.fake'
import type { CloudflareFakeOptions } from './cloudflare/cloudflare-client.fake'
import {
  accountChecks,
  bundleCheck,
  configCheck,
  doctorLines,
  formatCheck,
  hasFailed,
  localChecks
} from './doctor'
import type { AccountCheckOptions } from './doctor'
import { MailboxApiError } from './mailbox-api'
import { MailboxApiFake } from './mailbox-api.fake'
import type { MailboxApiFakeOptions } from './mailbox-api.fake'
import { permissions, tokenSteps } from './permissions'

const config = await Effect.runPromise(validateMailConfig(exampleConfig))

const environment = { CLOUDFLARE_ACCOUNT_ID: 'acct', CLOUDFLARE_API_TOKEN: 'token' }

async function lines(
  cloudflare: CloudflareFakeOptions = {},
  api: MailboxApiFakeOptions = {},
  options: {
    appVersion?: string
    config?: MailConfig | undefined
    forDeploy?: boolean
    hasCredentials?: boolean
  } = {}
): Promise<string[]> {
  const checkOptions: AccountCheckOptions =
    options.forDeploy === true
      ? { forDeploy: true }
      : {
          appVersion: options.appVersion ?? '0.1.0-abc',
          forDeploy: false,
          hasCredentials: options.hasCredentials ?? true
        }
  const checks = await Effect.runPromise(
    accountChecks('config' in options ? options.config : config, checkOptions).pipe(Effect.provide(Layer.mergeAll(CloudflareFake(cloudflare), MailboxApiFake(api))))
  )

  return checks.map(formatCheck)
}

const reached = (area: string) =>
  `✓ The token can reach ${area} (doctor cannot tell Read from Edit; deploy needs Edit)`

const allPermissions = permissions.map((permission) =>
  reached(
    `${permission.name.replace(/ > Edit$/, '')}${permission.scope === 'zone' ? ' in acme.dev' : ''}`
  )
)

test('a permission line says doctor cannot tell Read from Edit', async () => {
  expect((await lines())[1]).toEqual(
    '✓ The token can reach Account > D1 (doctor cannot tell Read from Edit; deploy needs Edit)'
  )
})

const passing = [
  '✓ Cloudflare accepts the API token',
  ...allPermissions,
  '✓ The account is on Workers Paid',
  '✓ Zero Trust is set up (acme.cloudflareaccess.com)',
  '✓ Zero Trust has One-time PIN, so people outside your Cloudflare account can sign in',
  '✓ acme.dev is a zone in this account',
  '✓ mail.acme.dev is under acme.dev, a zone in this account'
]

test('a ready account passes every check', async () => {
  expect(await lines({}, { version: Option.some('0.1.0-abc') })).toEqual([
    ...passing,
    '✓ The app at mail.acme.dev runs this version (0.1.0-abc)'
  ])
})

test('Bun and the two variables', () => {
  expect(localChecks('1.4.0', environment).map(formatCheck)).toEqual([
    '✓ Bun 1.4.0',
    '✓ CLOUDFLARE_API_TOKEN is set',
    '✓ CLOUDFLARE_ACCOUNT_ID is set'
  ])
  expect(localChecks('1.3.2', {}).map(formatCheck)).toEqual([
    '✗ Courier Crow needs Bun 1.4.0 or newer. You have 1.3.2. Run bun upgrade.',
    '✗ CLOUDFLARE_API_TOKEN is not set. Create a token with the steps below, then put it in .env in this folder or export it.',
    '✗ CLOUDFLARE_ACCOUNT_ID is not set. Copy it from the overview page of any domain in the Cloudflare dashboard (under API) into .env, or export it.'
  ])
})

test('a token Cloudflare does not accept stops the other checks', async () => {
  expect(await lines({ tokenActive: false })).toEqual([
    '✗ Cloudflare rejected the API token. Create a new one with the steps below and put it in CLOUDFLARE_API_TOKEN.',
    '- The other Cloudflare checks need a token Cloudflare accepts.'
  ])
})

test('names each missing permission and what to do', async () => {
  const result = await lines({ forbiddenAreas: ['zeroTrust', 'emailSending'] })

  expect(result.slice(1, 10)).toEqual([
    reached('Account > D1'),
    reached('Account > Workers R2 Storage'),
    reached('Account > Workers Scripts'),
    '✗ Account > Zero Trust > Edit is missing. Edit the token under My Profile > API Tokens and add it.',
    reached('Zone > Workers Routes in acme.dev'),
    reached('Zone > DNS in acme.dev'),
    reached('Zone > Email Routing Rules in acme.dev'),
    '✗ Account > Email Sending > Edit is missing for acme.dev. Edit the token under My Profile > API Tokens: add the permission, and include acme.dev under Zone Resources.',
    reached('Zone > Zone Settings in acme.dev')
  ])
})

test('a token that may not use queues is a warning, not a failure', async () => {
  const checks = await Effect.runPromise(
    accountChecks(config, { forDeploy: true }).pipe(
      Effect.provide(
        Layer.mergeAll(CloudflareFake({ forbiddenAreas: ['queues'] }), MailboxApiFake({}))
      )
    )
  )

  expect(checks.filter((check) => check.mark !== 'pass')).toEqual([
    {
      mark: 'warn',
      text: 'Account > Queues > Edit is missing. Bounces will not be shown. Edit the token under My Profile > API Tokens and add it.'
    }
  ])
})

const serverError = new CloudflareError({
  kind: 'other',
  message: 'Cloudflare answered with HTTP 500. Try again in a moment.'
})

test('probes the zone permissions in every zone the config uses', async () => {
  const twoZones = await Effect.runPromise(
    validateMailConfig({
      ...exampleConfig,
      app: { hostname: 'mail.example.org' },
      domains: {
        'acme.dev': { mailboxes: { hello: { people: ['chris'] } } },
        'other.dev': { mailboxes: { hello: { people: ['chris'] } } }
      }
    })
  )
  const calls: string[] = []
  const checks = await Effect.runPromise(
    accountChecks(twoZones, { forDeploy: true }).pipe(
      Effect.provide(
        Layer.mergeAll(
          CloudflareFake({ forbiddenZoneAreas: { 'other.dev': ['dns'] } }, calls),
          MailboxApiFake({})
        )
      )
    )
  )

  expect(checks.map(formatCheck).slice(5, 20)).toEqual([
    reached('Zone > Workers Routes in acme.dev'),
    reached('Zone > Workers Routes in other.dev'),
    reached('Zone > Workers Routes in example.org'),
    reached('Zone > DNS in acme.dev'),
    '✗ Zone > DNS > Edit is missing for other.dev. Edit the token under My Profile > API Tokens: add the permission, and include other.dev under Zone Resources.',
    reached('Zone > DNS in example.org'),
    reached('Zone > Email Routing Rules in acme.dev'),
    reached('Zone > Email Routing Rules in other.dev'),
    reached('Zone > Email Routing Rules in example.org'),
    reached('Account > Email Sending in acme.dev'),
    reached('Account > Email Sending in other.dev'),
    reached('Account > Email Sending in example.org'),
    reached('Zone > Zone Settings in acme.dev'),
    reached('Zone > Zone Settings in other.dev'),
    reached('Zone > Zone Settings in example.org')
  ])
  expect(calls.filter((call) => call.startsWith('probePermission dns'))).toEqual([
    'probePermission dns acme.dev',
    'probePermission dns other.dev',
    'probePermission dns example.org'
  ])
})

test('the Workers plan: an answer it does not recognise, or cannot read, is unknown', async () => {
  expect(
    await Promise.all(
      [
        { accountPlan: 'unrecognised' as const },
        {
          failures: {
            accountPlan: new CloudflareError({ kind: 'forbidden', message: 'HTTP 403' })
          }
        },
        { failures: { accountPlan: serverError } }
      ].map(async (options) => (await lines(options))[11])
    )
  ).toEqual([
    '? Could not tell whether this account is on Workers Paid. Courier Crow needs it. Check under Workers & Pages > Plans.',
    '? Could not tell whether this account is on Workers Paid. Courier Crow needs it. Check under Workers & Pages > Plans. Reading the plan needs Account > Billing > Read, which the token does not need otherwise.',
    '? Could not tell whether this account is on Workers Paid. Courier Crow needs it. Check under Workers & Pages > Plans. Reading the plan failed: Cloudflare answered with HTTP 500. Try again in a moment.'
  ])
})

test('a token check that fails on the way is unknown, and the other checks still run', async () => {
  expect(await lines({ failures: { verifyToken: serverError } }, { version: Option.some('0.1.0-abc') })).toEqual([
    '? Could not check the API token: Cloudflare answered with HTTP 500. Try again in a moment.',
    ...passing.slice(1),
    '✓ The app at mail.acme.dev runs this version (0.1.0-abc)'
  ])
})

test('a permission probe that fails on the way is unknown', async () => {
  expect((await lines({ failures: { probePermission: serverError } })).slice(1, 3)).toEqual([
    '? Could not check Account > D1 > Edit: Cloudflare answered with HTTP 500. Try again in a moment.',
    '? Could not check Account > Workers R2 Storage > Edit: Cloudflare answered with HTTP 500. Try again in a moment.'
  ])
})

test('zone lookups that fail on the way are unknown', async () => {
  const result = await lines({ failures: { zoneIdOf: serverError } })
  const notLookedUp = (permission: string, name: string) =>
    `? Could not check ${permission}: the zone of ${name} could not be looked up. Cloudflare answered with HTTP 500. Try again in a moment.`

  // The domain acme.dev and the hostname mail.acme.dev: both lookups failed.
  expect([...result.slice(5, 15), result[20]]).toEqual([
    notLookedUp('Zone > Workers Routes > Edit', 'acme.dev'),
    notLookedUp('Zone > Workers Routes > Edit', 'mail.acme.dev'),
    notLookedUp('Zone > DNS > Edit', 'acme.dev'),
    notLookedUp('Zone > DNS > Edit', 'mail.acme.dev'),
    notLookedUp('Zone > Email Routing Rules > Edit', 'acme.dev'),
    notLookedUp('Zone > Email Routing Rules > Edit', 'mail.acme.dev'),
    notLookedUp('Account > Email Sending > Edit', 'acme.dev'),
    notLookedUp('Account > Email Sending > Edit', 'mail.acme.dev'),
    notLookedUp('Zone > Zone Settings > Edit', 'acme.dev'),
    notLookedUp('Zone > Zone Settings > Edit', 'mail.acme.dev'),
    '? Could not check mail.acme.dev: Cloudflare answered with HTTP 500. Try again in a moment.'
  ])
})

test('Zero Trust, its sign-in methods and a domain that cannot be read are unknown', async () => {
  expect(
    [
      ...(await lines({ failures: { accessTeamDomain: serverError } })).slice(12, 13),
      ...(await lines({ failures: { identityProviderTypes: serverError } })).slice(13, 14),
      ...(await lines({ failures: { domainSetup: serverError } })).slice(14, 15)
    ]
  ).toEqual([
    '? Could not check Zero Trust: Cloudflare answered with HTTP 500. Try again in a moment.',
    '? Could not check the sign-in methods of Zero Trust: Cloudflare answered with HTTP 500. Try again in a moment.',
    '? Could not check acme.dev: Cloudflare answered with HTTP 500. Try again in a moment.'
  ])
})

test('the running app that cannot be read is unknown', async () => {
  expect(
    (
      await lines(
        {},
        { versionFailure: new MailboxApiError({ message: 'The app did not answer.' }) }
      )
    ).at(-1)
  ).toEqual('? Could not read the version of the app at mail.acme.dev: The app did not answer.')
})

test('Zero Trust that is not set up', async () => {
  expect((await lines({ accessOrganization: false })).slice(12, 13)).toEqual([
    '✗ Cloudflare Zero Trust is not set up for this account. Open https://one.dash.cloudflare.com/, choose a team name (the free plan is enough), then run bunx couriercrow doctor again.'
  ])
})

// A new organization signs in members of the Cloudflare account through the
// Cloudflare identity provider; everyone else needs One-time PIN.
test('the sign-in methods: One-time PIN, others without it, and none listed', async () => {
  expect(
    await Promise.all(
      [['onetimepin', 'github'], ['github'], []].map(
        async (identityProviders) => (await lines({ identityProviders }))[13]
      )
    )
  ).toEqual([
    '✓ Zero Trust has One-time PIN, so people outside your Cloudflare account can sign in',
    '! Zero Trust has no One-time PIN. Only people its other sign-in methods know can sign in. For anyone else, add it under Zero Trust > Integrations > Identity providers > Add new > One-time PIN.',
    '? Zero Trust lists no sign-in method. A new organization signs in members of your Cloudflare account through Cloudflare, which may not be listed. For anyone else, add One-time PIN under Zero Trust > Integrations > Identity providers > Add new > One-time PIN.'
  ])
})

test('a domain that is not a zone, and one with mail set up elsewhere', async () => {
  expect(
    (await lines({ domains: { 'acme.dev': { zoneId: null }, 'mail.acme.dev': { zoneId: null } } })).slice(
      5,
      10
    )
  ).toEqual([
    '- Zone > Workers Routes > Edit was not checked: no domain in mail.config.ts is a zone in this account yet.',
    '- Zone > DNS > Edit was not checked: no domain in mail.config.ts is a zone in this account yet.',
    '- Zone > Email Routing Rules > Edit was not checked: no domain in mail.config.ts is a zone in this account yet.',
    '- Account > Email Sending > Edit was not checked: no domain in mail.config.ts is a zone in this account yet.',
    '- Zone > Zone Settings > Edit was not checked: no domain in mail.config.ts is a zone in this account yet.'
  ])
  expect(
    (await lines({ domains: { 'acme.dev': { zoneId: null }, 'mail.acme.dev': { zoneId: null } } })).slice(
      14,
      16
    )
  ).toEqual([
    '✗ acme.dev is not a zone in this Cloudflare account. Add it to Cloudflare and point its nameservers there, then run bunx couriercrow doctor again.',
    '✗ mail.acme.dev is not under a domain in this Cloudflare account. Add acme.dev to Cloudflare first, or change app.hostname.'
  ])
  expect(
    (await lines({ domains: { 'acme.dev': { foreignMxHosts: ['aspmx.l.google.com'] } } }))[14]
  ).toEqual(
    '! acme.dev already has MX records pointing to aspmx.l.google.com. Deploying would move incoming mail to Courier Crow. Run deploy with --take-over to continue.'
  )
})

test('the version of the deployed app', async () => {
  expect((await lines({}, { version: Option.none() })).at(-1)).toEqual(
    '- The app is not deployed yet. bunx couriercrow deploy deploys it.'
  )
  expect((await lines({}, { version: Option.some('0.0.9-old') })).at(-1)).toEqual(
    '! The app at mail.acme.dev runs 0.0.9-old; this command line has 0.1.0-abc. bunx couriercrow deploy updates it.'
  )
})

test('without deploy credentials the app cannot be read, which is not the same as not deployed', async () => {
  expect(
    (await lines({}, { version: Option.none() }, { hasCredentials: false })).at(-1)
  ).toEqual('? Could not read the app: there are no deploy credentials in this folder.')
})

test('RESEND_API_KEY when an app has series', async () => {
  const withSeries = await Effect.runPromise(
    validateMailConfig({
      ...exampleConfig,
      apps: {
        shop: {
          domain: 'acme.dev',
          senders: ['hello'],
          series: { from: 'hello', postalAddress: 'Acme, 1 Main St' },
          viewers: ['chris']
        }
      },
      series: { provider: 'resend' }
    })
  )
  const state = Option.some({ apps: [], domains: [], mailboxes: [], people: [], seriesProvider: null })

  expect(
    (await lines({}, { state, version: Option.some('0.1.0-abc') }, { config: withSeries })).at(-1)
  ).toEqual('! Series will not send until you run bunx couriercrow set-secret RESEND_API_KEY.')
  expect(
    (
      await lines(
        {},
        { seriesProviderKey: true, state, version: Option.some('0.1.0-abc') },
        { config: withSeries }
      )
    ).at(-1)
  ).toEqual('✓ RESEND_API_KEY is set')
})

test('deploy runs the same checks without the ones deploy itself takes care of', async () => {
  expect(await lines({}, {}, { forDeploy: true })).toEqual(passing)
})

test('prints the token steps after the lines when a line asks for a token', () => {
  const missing = localChecks('1.4.0', { CLOUDFLARE_ACCOUNT_ID: 'acct' })

  expect(doctorLines(missing)).toEqual([
    '✓ Bun 1.4.0',
    '✗ CLOUDFLARE_API_TOKEN is not set. Create a token with the steps below, then put it in .env in this folder or export it.',
    '✓ CLOUDFLARE_ACCOUNT_ID is set',
    '',
    ...tokenSteps
  ])
  expect(doctorLines(localChecks('1.4.0', environment))).toEqual([
    '✓ Bun 1.4.0',
    '✓ CLOUDFLARE_API_TOKEN is set',
    '✓ CLOUDFLARE_ACCOUNT_ID is set'
  ])
})

test('the config and the bundle', () => {
  expect(
    [
      configCheck(Result.succeed(config)),
      configCheck(Result.fail(new ConfigError({ message: 'people.chris needs an email and a name.' }))),
      bundleCheck(Result.succeed('0.1.0-abc')),
      bundleCheck(Result.fail({ message: 'The couriercrow package is incomplete.' }))
    ].map(formatCheck)
  ).toEqual([
    '✓ mail.config.ts is valid',
    '✗ people.chris needs an email and a name.',
    '✓ The app bundle is built (0.1.0-abc)',
    '✗ The couriercrow package is incomplete.'
  ])
})

test('parses doctor', () => {
  expect([parseArguments(['doctor']), parseArguments(['doctor', '--config', 'a/mail.ts'])]).toEqual([
    { _tag: 'Doctor', configPath: './mail.config.ts' },
    { _tag: 'Doctor', configPath: 'a/mail.ts' }
  ])
})

test('fails only on a failing line', async () => {
  const checks = await Effect.runPromise(
    accountChecks(config, { appVersion: '0.1.0-abc', forDeploy: false, hasCredentials: true }).pipe(
      Effect.provide(
        Layer.mergeAll(CloudflareFake({ accountPlan: 'unrecognised' }), MailboxApiFake({}))
      )
    )
  )

  expect(hasFailed(checks)).toEqual(false)
  expect(hasFailed([...checks, { mark: 'fail', text: 'x' }])).toEqual(true)
})
