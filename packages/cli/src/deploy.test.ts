import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  desiredState,
  DomainName,
  EmailAddress,
  exampleConfig,
  maxChangesPerRequest,
  planChanges,
  validateMailConfig
} from '@couriercrow/core'
import type { MailConfig } from '@couriercrow/core'
import { Effect, Option, Schema } from 'effect'
import { afterEach, beforeEach, expect, test } from 'bun:test'

import { appVersionFor } from './build-config'
import { CloudflareError } from './cloudflare/cloudflare-client'
import { DeployBlocked } from './cloudflare/cloudflare-state'
import { paidPlanMessage } from './cloudflare/cloudflare-live'
import {
  credentialsMissingMessage,
  deployPolicyName
} from './cloudflare/first-run'
import { mailBatchSize, needsYesMessage } from './deploy'
import type { DeployOptions } from './deploy'
import {
  afterChecks,
  appVersion,
  hostname,
  prepareDirectory,
  setup as worldSetup
} from './deploy-world'
import type { World } from './deploy-world'
import { MailboxApiError } from './mailbox-api'
import { tokenSteps } from './permissions'
import { buildPlan, missingPermissionMessage } from './plan'
import { WranglerError } from './wrangler'

const config: MailConfig = await Effect.runPromise(
  validateMailConfig(exampleConfig)
)
const desired = desiredState(config)
const domain = Schema.decodeUnknownSync(DomainName)('acme.dev')
const chris = Schema.decodeUnknownSync(EmailAddress)('chris@example.com')
const sam = Schema.decodeUnknownSync(EmailAddress)('sam@example.com')
let directory = ''
let bundleDirectory = ''

beforeEach(async () => {
  ;({ bundleDirectory, directory } = await prepareDirectory())
})

afterEach(async () => {
  await rm(directory, { force: true, recursive: true })
})

// The fakes of deploy-world, with the folder of this test.
function setup(world: Partial<World> = {}) {
  const made = worldSetup({ bundleDirectory, directory, ...world })

  return {
    ...made,
    run: (target: MailConfig = config, options: Partial<DeployOptions> = {}) =>
      made.run(target, options)
  }
}

const buildConfigPath = () => join(directory, '.courier-crow', 'build', 'wrangler.json')

test('applies a first deploy in order and leaves nothing to plan', async () => {
  const { calls, layer, run } = setup()
  const result = await Effect.runPromise(run())

  expect(result.applied).toEqual(true)
  expect(result.warnings).toEqual([])
  expect(afterChecks(calls)).toEqual([
    'version',
    'currentState',
    'domainSetup acme.dev',
    'accessPolicyEmails',
    'accessApplicationSettings mail.acme.dev',
    // The plan looks at what the app would create or reuse.
    'findDatabase courier-crow',
    'findBucket courier-crow',
    'findAccessApplication mail.acme.dev',
    'workerExists courier-crow',
    'findQueue courier-crow',
    'deliverySubscriptions queue-courier-crow',
    // First-run setup: whether the deploy credentials can be reused is
    // known before anything is created.
    'findAccessApplication mail.acme.dev',
    'serviceTokens',
    'findDatabase courier-crow',
    'createDatabase courier-crow',
    'findBucket courier-crow',
    'createBucket courier-crow',
    'accessTeamDomain',
    'createAccessApplication mail.acme.dev',
    'accessPolicies application-1',
    'createServiceToken courier-crow deploy mail.acme.dev',
    'createAccessPolicy application-1 Courier Crow deploy',
    'createAccessPolicy application-1 Courier Crow people',
    `wrangler applyMigrations ${buildConfigPath()}`,
    `wrangler deploy ${buildConfigPath()}`,
    // Receiving first, sending last.
    'domainSetup acme.dev',
    'enableRouting acme.dev',
    'setCatchAll acme.dev',
    'onboardSending acme.dev',
    'version',
    'applyChanges 8'
  ])

  const again = await Effect.runPromise(
    buildPlan(config, { appVersion, takeOver: false }).pipe(Effect.provide(layer))
  )

  expect(again).toEqual({
    app: 'unchanged',
    cloudflare: [],
    appsWithoutCredentials: [],
    currentPeople: desired.people,
    mail: [],
    resources: []
  })
})

test('shows the plan before it changes anything', async () => {
  const { lines, run } = setup()

  await Effect.runPromise(run())

  expect(lines[0]).toContain('+ deploy the Courier Crow app to mail.acme.dev')
  expect(lines.at(-1)).toEqual('Deploy finished.')
})

const zeroTrustMissing =
  '✗ Cloudflare Zero Trust is not set up for this account. Open https://one.dash.cloudflare.com/, choose a team name (the free plan is enough), then run bunx couriercrow doctor again.'

test('stops with the lines of crow doctor before any change when a check fails', async () => {
  const { calls, run } = setup({
    cloudflare: { accessOrganization: false, forbiddenAreas: ['databases'] }
  })
  const error = await Effect.runPromise(Effect.flip(run()))

  expect(error).toEqual(
    new DeployBlocked({
      message: [
        '✗ Account > D1 > Edit is missing. Edit the token under My Profile > API Tokens and add it.',
        zeroTrustMissing,
        // The fix of the first line is the token: the steps doctor prints.
        '',
        ...tokenSteps
      ].join('\n')
    })
  )
  expect(calls.includes('version')).toEqual(false)
  expect(calls.some((call) => /^(create|delete|set|update|enable|onboard)/.test(call))).toEqual(
    false
  )
})

test('a failed check whose fix is not the token stops without the token steps', async () => {
  const { run } = setup({ cloudflare: { accessOrganization: false } })

  expect(await Effect.runPromise(Effect.flip(run()))).toEqual(
    new DeployBlocked({ message: zeroTrustMissing })
  )
})

test('a check that cannot tell is a warning and does not stop deploy', async () => {
  const { run } = setup({ cloudflare: { accountPlan: 'unrecognised' } })
  const result = await Effect.runPromise(run())

  expect({ applied: result.applied, warnings: result.warnings }).toEqual({
    applied: true,
    warnings: [
      '? Could not tell whether this account is on Workers Paid. Courier Crow needs it. Check under Workers & Pages > Plans.'
    ]
  })
})

test('--skip-checks skips the checks and says so', async () => {
  const { calls, run } = setup({ cloudflare: { forbiddenAreas: ['databases'] } })
  const result = await Effect.runPromise(run(config, { skipChecks: true }))

  expect({ applied: result.applied, warnings: result.warnings }).toEqual({
    applied: true,
    warnings: ['Skipped the checks. Run bunx couriercrow doctor to see them.']
  })
  expect(calls.slice(0, 1)).toEqual(['version'])
})

test('does nothing for a blocked plan', async () => {
  const { calls, run } = setup({
    cloudflare: {
      domains: { 'acme.dev': { foreignMxHosts: ['aspmx.l.google.com'] } }
    }
  })
  const error = await Effect.runPromise(Effect.flip(run()))

  expect(error).toBeInstanceOf(DeployBlocked)
  expect(afterChecks(calls)).toEqual(['version', 'currentState', 'domainSetup acme.dev'])
})

test('writes the credentials with mode 600 and ignores .courier-crow', async () => {
  const { run } = setup()

  await Effect.runPromise(run())

  const path = join(directory, '.courier-crow', 'credentials.json')

  expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
    clientId: 'client-token-2',
    clientSecret: 'secret-token-2'
  })
  expect((await stat(path)).mode & 0o777).toEqual(0o600)
  expect(await readFile(join(directory, '.gitignore'), 'utf8')).toEqual(
    '.courier-crow/\n'
  )
})

test('fills the Worker config in .courier-crow/build', async () => {
  const { run } = setup()

  await Effect.runPromise(run())

  const filled: Record<string, unknown> = JSON.parse(
    await readFile(buildConfigPath(), 'utf8')
  )

  expect({
    assets: filled['assets'],
    d1: filled['d1_databases'],
    main: filled['main'],
    // Reachable only on the hostname behind Access, and exactly the built file.
    flags: {
      no_bundle: filled['no_bundle'],
      preview_urls: filled['preview_urls'],
      workers_dev: filled['workers_dev']
    },
    r2: filled['r2_buckets'],
    routes: filled['routes'],
    vars: filled['vars']
  }).toEqual({
    assets: {
      binding: 'ASSETS',
      directory: '../../bundle/web',
      not_found_handling: 'single-page-application',
      run_worker_first: ['/api', '/api/*', '/u/*']
    },
    d1: [
      {
        binding: 'DATABASE',
        database_id: 'database-courier-crow',
        database_name: 'courier-crow',
        migrations_dir: '../../bundle/migrations'
      }
    ],
    main: '../../bundle/worker/worker.js',
    flags: { no_bundle: true, preview_urls: false, workers_dev: false },
    r2: [{ binding: 'MAIL_STORE', bucket_name: 'courier-crow' }],
    routes: [{ custom_domain: true, pattern: hostname }],
    vars: {
      ACCESS_AUDIENCE: 'audience-mail.acme.dev',
      ACCESS_TEAM_DOMAIN: 'acme.cloudflareaccess.com',
      APP_HOSTNAME: hostname,
      APP_VERSION: appVersion,
      AUTHENTICATION_HOST: '',
      BRANDING_ACCENT_COLOR: '',
      BRANDING_NAME: '',
      DEPLOY_CLIENT_ID: 'client-token-2'
    }
  })
})

test('reuses what exists: database, bucket, application and credentials', async () => {
  await mkdir(join(directory, '.courier-crow'))
  await writeFile(
    join(directory, '.courier-crow', 'credentials.json'),
    JSON.stringify({ clientId: 'stored-id', clientSecret: 'stored-secret' })
  )

  const { calls, run } = setup({
    api: { version: Option.some('0.0.0-old') },
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'old-audience', id: 'application-0' }
      },
      buckets: ['courier-crow'],
      databases: ['courier-crow'],
      deployPolicyTokenId: 'token-9',
      serviceTokens: [
        {
          clientId: 'stored-id',
          id: 'token-9',
          name: 'courier-crow deploy mail.acme.dev'
        }
      ]
    }
  })

  await Effect.runPromise(run())

  expect(calls.filter((call) => call.startsWith('create'))).toEqual([
    'createAccessPolicy application-0 Courier Crow people'
  ])

  const filled: { vars: Record<string, string> } = JSON.parse(
    await readFile(buildConfigPath(), 'utf8')
  )

  expect(filled.vars).toEqual({
    ACCESS_AUDIENCE: 'old-audience',
    ACCESS_TEAM_DOMAIN: 'acme.cloudflareaccess.com',
    APP_HOSTNAME: 'mail.acme.dev',
    APP_VERSION: appVersion,
    AUTHENTICATION_HOST: '',
    BRANDING_ACCENT_COLOR: '',
    BRANDING_NAME: '',
    DEPLOY_CLIENT_ID: 'stored-id'
  })
})

test('a change of the branding and the authentication host alone deploys the app again with them in the variables', async () => {
  const branding = { accentColor: '#2563eb', name: 'Acme Mail' }
  const branded = await Effect.runPromise(
    validateMailConfig({
      ...exampleConfig,
      app: { authenticationHost: 'mx.example.net', branding, hostname }
    })
  )

  await mkdir(join(directory, '.courier-crow'))
  await writeFile(
    join(directory, '.courier-crow', 'credentials.json'),
    JSON.stringify({ clientId: 'stored-id', clientSecret: 'stored-secret' })
  )

  // The app runs this bundle, without branding.
  const { calls, run } = setup({
    api: { version: Option.some(appVersion) },
    cloudflare: {
      accessApplications: { [hostname]: { audience: 'audience', id: 'application-0' } },
      buckets: ['courier-crow'],
      databases: ['courier-crow'],
      deployPolicyTokenId: 'token-9',
      serviceTokens: [{ clientId: 'stored-id', id: 'token-9', name: `courier-crow deploy ${hostname}` }]
    }
  })

  await Effect.runPromise(run(branded))

  const filled: { vars: Record<string, string> } = JSON.parse(
    await readFile(buildConfigPath(), 'utf8')
  )

  expect(calls).toContain(`wrangler deploy ${buildConfigPath()}`)
  expect([
    filled.vars['BRANDING_NAME'],
    filled.vars['BRANDING_ACCENT_COLOR'],
    filled.vars['AUTHENTICATION_HOST']
  ]).toEqual(['Acme Mail', '#2563eb', 'mx.example.net'])
  expect(filled.vars['APP_VERSION']).toEqual(appVersionFor(appVersion, branded.app))
})

test('creates new deploy credentials when the file is missing', async () => {
  const { calls, lines, run } = setup({
    api: { version: Option.some('0.0.0-old') },
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'old-audience', id: 'application-0' }
      }
    }
  })

  await Effect.runPromise(run())

  expect(calls).toContain('createServiceToken courier-crow deploy mail.acme.dev')
  expect(calls).not.toContain('createAccessApplication mail.acme.dev')
  expect(lines).toContain(credentialsMissingMessage)
  expect(
    JSON.parse(await readFile(join(directory, '.courier-crow', 'credentials.json'), 'utf8'))
  ).toEqual({ clientId: 'client-token-1', clientSecret: 'secret-token-1' })

  const filled: { vars: Record<string, string> } = JSON.parse(
    await readFile(buildConfigPath(), 'utf8')
  )

  expect(filled.vars['DEPLOY_CLIENT_ID']).toEqual('client-token-1')
})

test('does not mention new credentials on a first deploy', async () => {
  const { lines, run } = setup()

  await Effect.runPromise(run())

  expect(lines).not.toContain(credentialsMissingMessage)
})

test('updates the policies it made when they exist', async () => {
  const { calls, run } = setup({
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'old-audience', id: 'application-0' }
      },
      accessPolicyEmails: [chris]
    }
  })

  await Effect.runPromise(run())

  expect(
    calls.filter(
      (call) => call.startsWith('createAccessPolicy') || call.startsWith('updateAccessPolicy')
    )
  ).toEqual([
    `createAccessPolicy application-0 ${deployPolicyName}`,
    'updateAccessPolicy application-0 policy-seed'
  ])
})

test('applies Cloudflare and mail changes without the app when it is current', async () => {
  const { calls, layer, run } = setup({
    api: {
      state: Option.some({
        apps: [],
        domains: desired.domains,
        mailboxes: desired.mailboxes.map((mailbox) => ({
          ...mailbox,
          state: 'active' as const
        })),
        people: desired.people,
        seriesProvider: null
      }),
      version: Option.some(appVersion)
    },
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'audience', id: 'application-0' }
      },
      accessPolicyEmails: [chris],
      domains: {
        'acme.dev': {
          catchAllPointsToWorker: true,
          routingEnabled: true,
          sendingOnboarded: true
        }
      }
    }
  })

  await Effect.runPromise(run())

  expect(afterChecks(calls).slice(5)).toEqual([
    // The plan looks for app tokens that no app uses, and for what a move
    // from another hostname left behind.
    'serviceTokens',
    'mailboxApplications',
    'findQueue courier-crow',
    'deliverySubscriptions queue-courier-crow',
    'findAccessApplication mail.acme.dev',
    'accessPolicies application-0',
    'updateAccessPolicy application-0 policy-seed'
  ])
  expect(
    await Effect.runPromise(
      buildPlan(config, { appVersion, takeOver: false }).pipe(Effect.provide(layer))
    )
  ).toEqual({
    app: 'unchanged',
    cloudflare: [],
    appsWithoutCredentials: [],
    currentPeople: desired.people,
    mail: [],
    resources: []
  })
})

test('warns about Workers Paid and still applies routing and mail', async () => {
  const { calls, run } = setup({
    cloudflare: {
      failures: {
        onboardSending: new CloudflareError({
          kind: 'paidPlanRequired',
          message: paidPlanMessage
        })
      }
    }
  })
  const result = await Effect.runPromise(run())

  expect(result.warnings).toEqual([
    'Sending mail needs the Workers Paid plan ($5 a month). Upgrade the account in the Cloudflare dashboard, then run deploy again. Courier Crow needs that plan for D1\'s query limits too: without it the daily clean-up and received mail with many attachments fail.'
  ])
  expect(calls).toContain('enableRouting acme.dev')
  expect(calls).toContain('setCatchAll acme.dev')
  expect(calls.at(-1)).toEqual('applyChanges 8')
})

test('says that sending needs a few minutes after onboarding', async () => {
  const { lines, run } = setup()

  await Effect.runPromise(run())

  expect(lines).toContain(
    'Sending for acme.dev is set up. DNS changes can take 5 to 15 minutes before sending works.'
  )
})

test('turns other Cloudflare errors while onboarding sending into a warning', async () => {
  const { run } = setup({
    cloudflare: {
      failures: {
        onboardSending: new CloudflareError({ kind: 'other', message: 'Boom.' })
      }
    }
  })

  expect((await Effect.runPromise(run())).warnings).toHaveLength(1)
})

test('names the missing permission when a zone call is forbidden', async () => {
  const { calls, run } = setup({
    cloudflare: {
      failures: {
        enableRouting: new CloudflareError({
          kind: 'forbidden',
          message: 'HTTP 403'
        })
      }
    }
  })

  expect(await Effect.runPromise(Effect.flip(run()))).toEqual(
    new CloudflareError({
      kind: 'forbidden',
      message: missingPermissionMessage(domain)
    })
  )
  expect(calls).not.toContain('applyChanges 8')
})

test('names the step when posting mail changes fails', async () => {
  const { run } = setup({
    api: { applyFailure: new MailboxApiError({ message: 'The API said no.' }) }
  })

  expect(await Effect.runPromise(Effect.flip(run()))).toEqual(
    new MailboxApiError({
      message:
        'The mail changes could not be applied (batch 1 of 1). The API said no. Run deploy again. Steps already applied are skipped.'
    })
  )
})

test('posts mail changes in batches of 200, the most the API takes, in plan order', async () => {
  const many = await Effect.runPromise(
    validateMailConfig({
      app: { hostname },
      domains: {
        'acme.dev': {
          mailboxes: Object.fromEntries(
            Array.from({ length: 600 }, (_, index) => [
              `box${index}`,
              { people: ['chris'] }
            ])
          )
        }
      },
      people: { chris: { email: 'chris@example.com', name: 'Chris' } }
    })
  )
  const { apiCalls, run } = setup()
  const result = await Effect.runPromise(run(many))

  expect(mailBatchSize).toEqual(maxChangesPerRequest)
  expect(apiCalls.appliedChanges.map((batch) => batch.length)).toEqual([
    200, 200, 200, 200, 200, 200, 2
  ])
  expect(apiCalls.appliedChanges.flat()).toEqual([...result.plan.mail])
  expect(result.plan.mail).toEqual(
    planChanges(desiredState(many), {
      apps: [],
      domains: [],
      mailboxes: [],
      people: [],
      seriesProvider: null
    })
  )
})

test('fails when the app does not answer after it was deployed', async () => {
  const { calls, run } = setup({ appAnswers: false })

  expect(await Effect.runPromise(Effect.flip(run()))).toEqual(
    new MailboxApiError({
      message:
        'The Courier Crow app was deployed but is not answering at mail.acme.dev yet. DNS for a new hostname can take a few minutes. Run deploy again.'
    })
  )
  expect(calls).not.toContain('applyChanges 8')
})

test('stops when wrangler fails and changes no domain', async () => {
  const failure = new WranglerError({
    message: 'wrangler deploy failed. See the output above.'
  })
  const { calls, run } = setup({ wranglerFailures: { deploy: failure } })

  expect(await Effect.runPromise(Effect.flip(run()))).toEqual(failure)
  expect(calls).not.toContain('enableRouting acme.dev')
})

test('does not deploy when migrations fail', async () => {
  const failure = new WranglerError({
    message: 'wrangler d1 migrations apply failed. See the output above.'
  })
  const { calls, run } = setup({
    wranglerFailures: { applyMigrations: failure }
  })

  expect(await Effect.runPromise(Effect.flip(run()))).toEqual(failure)
  expect(calls.some((call) => call.startsWith('wrangler deploy'))).toEqual(false)
})

test('says what --take-over replaces, then replaces it', async () => {
  const { calls, layer, lines, run } = setup({
    cloudflare: {
      domains: {
        'acme.dev': {
          foreignMxHosts: ['aspmx.l.google.com'],
          foreignRoutingRuleCount: 2
        }
      }
    }
  })

  await Effect.runPromise(run(config, { takeOver: true }))

  expect(lines[0]).toContain('  - replace MX records pointing to aspmx.l.google.com')
  expect(lines[0]).toContain('  - remove routing rule: mail for rule-acme.dev-0')
  expect(lines[0]).toContain('  - remove routing rule: mail for rule-acme.dev-1')
  expect(calls.filter((call) => /^(delete|enableRouting)/.test(call))).toEqual([
    'deleteDnsRecord acme.dev mx-acme.dev-0',
    'deleteRoutingRule acme.dev rule-acme.dev-0',
    'deleteRoutingRule acme.dev rule-acme.dev-1',
    'enableRouting acme.dev'
  ])
  expect(
    (
      await Effect.runPromise(
        buildPlan(config, { appVersion, takeOver: false }).pipe(Effect.provide(layer))
      )
    ).cloudflare
  ).toEqual([])
})

test('names the permission when removing old MX records is forbidden', async () => {
  const { run } = setup({
    cloudflare: {
      domains: { 'acme.dev': { foreignMxHosts: ['aspmx.l.google.com'] } },
      failures: {
        deleteDnsRecord: new CloudflareError({
          kind: 'forbidden',
          message: 'HTTP 403'
        })
      }
    }
  })

  expect(
    await Effect.runPromise(Effect.flip(run(config, { takeOver: true })))
  ).toEqual(
    new CloudflareError({
      kind: 'forbidden',
      message:
        'The Cloudflare API token cannot remove the old MX records of acme.dev. Add the permission Zone > DNS > Edit to the token and run deploy again.'
    })
  )
})

test('stops without a question when stdout is not a terminal and --yes is missing', async () => {
  const { calls, run } = setup({ terminal: { stdoutIsTerminal: false } })

  expect(await Effect.runPromise(Effect.flip(run(config, { yes: false })))).toEqual(
    new DeployBlocked({ message: needsYesMessage })
  )
  expect(needsYesMessage).toEqual(
    'Run deploy with --yes to apply changes without a prompt.'
  )
  expect(calls.some((call) => call.startsWith('create'))).toEqual(false)
})

test('applies without a terminal when --yes is given and the deploy credentials work', async () => {
  const { run } = setup({
    cloudflare: {
      accessApplications: { [hostname]: { audience: 'audience', id: 'application-0' } },
      deployPolicyTokenId: 'token-deploy',
      serviceTokens: [
        { clientId: 'client-ci', id: 'token-deploy', name: `courier-crow deploy ${hostname}` }
      ]
    },
    options: {
      environment: {
        COURIER_CROW_DEPLOY_CLIENT_ID: 'client-ci',
        COURIER_CROW_DEPLOY_CLIENT_SECRET: 'secret-ci'
      }
    },
    terminal: { stdoutIsTerminal: false }
  })

  expect((await Effect.runPromise(run())).applied).toEqual(true)
})

test('asks for confirmation and applies on yes', async () => {
  const { lines, run } = setup({ terminal: { answers: ['yes'] } })
  const result = await Effect.runPromise(run(config, { yes: false }))

  expect(result.applied).toEqual(true)
  expect(lines[1]).toEqual('? Apply these changes? (yes/no)')
})

test('stops with Nothing was changed. unless the answer is yes', async () => {
  for (const answer of ['no', '', 'y']) {
    const { calls, lines, run } = setup({ terminal: { answers: [answer] } })
    const result = await Effect.runPromise(run(config, { yes: false }))

    expect(result.applied).toEqual(false)
    expect(lines.at(-1)).toEqual('Nothing was changed.')
    expect(calls.some((call) => call.startsWith('create'))).toEqual(false)
  }
})

test('prints the no-changes line and does not ask when the plan is empty', async () => {
  const { lines, run } = setup({
    api: {
      state: Option.some({
        apps: [],
        domains: desired.domains,
        mailboxes: desired.mailboxes.map((mailbox) => ({
          ...mailbox,
          state: 'active' as const
        })),
        people: desired.people,
        seriesProvider: null
      }),
      version: Option.some(appVersion)
    },
    cloudflare: {
      accessPolicyEmails: [chris, sam],
      domains: {
        'acme.dev': {
          catchAllPointsToWorker: true,
          routingEnabled: true,
          sendingOnboarded: true
        }
      }
    }
  })
  const result = await Effect.runPromise(run(config, { yes: false }))

  expect(result.applied).toEqual(false)
  expect(lines).toEqual(['No changes. Everything matches mail.config.ts.'])
})

test('sets the session cookie of an existing Access application to SameSite=Lax and keeps its other settings', async () => {
  const { calls, inspect, layer, run } = setup({
    api: {
      state: Option.some({
        apps: [],
        domains: desired.domains,
        mailboxes: desired.mailboxes.map((mailbox) => ({
          ...mailbox,
          state: 'active' as const
        })),
        people: desired.people,
        seriesProvider: null
      }),
      version: Option.some(appVersion)
    },
    cloudflare: {
      accessApplicationCookies: { [hostname]: 'none' },
      accessApplicationFields: {
        [hostname]: { allowed_idps: ['idp-1'], session_duration: '24h' }
      },
      appsPolicyTokenIds: ['token-shop'],
      deployPolicyTokenId: 'token-deploy',
      accessApplications: {
        [hostname]: { audience: 'audience', id: 'application-0' },
        [`${hostname}/u/*`]: { audience: 'audience-u', id: 'application-u' }
      },
      accessPolicyEmails: [chris, sam],
      domains: {
        'acme.dev': {
          catchAllPointsToWorker: true,
          routingEnabled: true,
          sendingOnboarded: true
        }
      },
      unsubscribePolicyApplicationIds: ['application-u']
    }
  })
  const unsubscribeBefore = inspect.applicationRecord?.(`${hostname}/u/*`)
  const result = await Effect.runPromise(run(config, { yes: true }))
  const again = await Effect.runPromise(
    buildPlan(config, { appVersion, takeOver: false }).pipe(Effect.provide(layer))
  )

  expect(result.applied).toEqual(true)
  expect(afterChecks(calls).filter((call) => /accessapplication/i.test(call))).toEqual([
    'accessApplicationSettings mail.acme.dev',
    'updateAccessApplication application-0',
    'accessApplicationSettings mail.acme.dev'
  ])
  expect(again.cloudflare).toEqual([])
  expect(inspect.applicationRecord?.(hostname)).toEqual({
    allowed_idps: ['idp-1'],
    aud: 'audience',
    created_at: '2026-01-01T00:00:00Z',
    id: 'application-0',
    policies: expect.any(Array),
    same_site_cookie_attribute: 'lax',
    session_duration: '24h'
  })
  // The policies are not part of the application update: the fake drops
  // them when an update sends them. The deploy token's and the apps' stay
  // attached as they were, and so does the unsubscribe application.
  expect(
    inspect.policies?.map((policy) => [policy.name, policy.serviceTokenIds])
  ).toEqual([
    ['Courier Crow people', []],
    ['Courier Crow deploy', ['token-deploy']],
    ['Courier Crow apps', ['token-shop']],
    ['Courier Crow unsubscribe', []]
  ])
  expect(inspect.applicationRecord?.(`${hostname}/u/*`)).toEqual(unsubscribeBefore)
})
