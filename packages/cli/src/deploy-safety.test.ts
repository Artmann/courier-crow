import { rm, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import {
  desiredState,
  DomainName,
  EmailAddress,
  exampleConfig,
  validateMailConfig
} from '@couriercrow/core'
import type { CurrentState, MailConfig } from '@couriercrow/core'
import { Effect, Layer, Option, Schema } from 'effect'
import { afterEach, beforeEach, expect, test } from 'bun:test'

import { CloudflareError } from './cloudflare/cloudflare-client'
import { CloudflareFake } from './cloudflare/cloudflare-client.fake'
import { DeployBlocked } from './cloudflare/cloudflare-state'
import { DeployFailed } from './cloudflare/first-run'
import { paidPlanMessage } from './cloudflare/cloudflare-live'
import { deploy } from './deploy'
import { afterChecks, appVersion, hostname, prepareDirectory, setup } from './deploy-world'
import type { World } from './deploy-world'
import { MailboxApi, MailboxApiError } from './mailbox-api'
import { buildPlan, missingPermissionMessage } from './plan'
import { TerminalFake } from './terminal.fake'
import { WranglerFake } from './wrangler.fake'

const config: MailConfig = await Effect.runPromise(
  validateMailConfig(exampleConfig)
)
const desired = desiredState(config)
const domain = Schema.decodeUnknownSync(DomainName)('acme.dev')
const chris = Schema.decodeUnknownSync(EmailAddress)('chris@example.com')
const sam = Schema.decodeUnknownSync(EmailAddress)('sam@example.com')
const old = Schema.decodeUnknownSync(EmailAddress)('old@example.com')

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

const settledDomains = {
  'acme.dev': {
    catchAllPointsToWorker: true,
    routingEnabled: true,
    sendingOnboarded: true
  }
}

let directory = ''
let bundleDirectory = ''

beforeEach(async () => {
  ;({ bundleDirectory, directory } = await prepareDirectory())
})

afterEach(async () => {
  await rm(directory, { force: true, recursive: true })
})

function world(overrides: Partial<World> = {}) {
  return setup({ bundleDirectory, directory, ...overrides })
}

const forbidden = new CloudflareError({ kind: 'forbidden', message: 'HTTP 403' })

// --- 1. take-over deletes what the plan showed ------------------------------

const foreign = {
  'acme.dev': {
    foreignMxHosts: ['aspmx.l.google.com'],
    foreignRoutingRuleCount: 1
  }
}

test('leaves a record that appeared after the plan and says so', async () => {
  const { calls, inspect, lines, run } = world({
    cloudflare: { domains: foreign },
    terminal: {
      answers: ['yes'],
      onAsk: () => {
        inspect.addMxRecord?.('acme.dev', 'late.example.net')
      }
    }
  })

  expect(
    await Effect.runPromise(Effect.flip(run(config, { takeOver: true, yes: false })))
  ).toEqual(
    new DeployBlocked({
      message:
        'acme.dev changed while you were confirming: new MX records or routing rules appeared. Run deploy --take-over again to see and confirm them.'
    })
  )
  expect(calls).toContain('deleteDnsRecord acme.dev mx-acme.dev-0')
  expect(calls).not.toContain('deleteDnsRecord acme.dev mx-acme.dev-late-1')
  expect(calls).not.toContain('enableRouting acme.dev')
  expect(lines).toBeDefined()
})

test('skips a record that is gone by the time it is deleted', async () => {
  const { calls, inspect, run } = world({
    cloudflare: { domains: foreign },
    terminal: {
      answers: ['yes'],
      onAsk: () => {
        inspect.removeMxRecord?.('acme.dev', 'mx-acme.dev-0')
      }
    }
  })
  const result = await Effect.runPromise(
    run(config, { takeOver: true, yes: false })
  )

  expect(result.applied).toEqual(true)
  expect(calls).toContain('deleteDnsRecord acme.dev mx-acme.dev-0')
  expect(calls).toContain('enableRouting acme.dev')
})

// --- 3. sending that fails does not block receiving -------------------------

const sendingLink = 'https://dash.cloudflare.com/acct/acme.dev/email/sending'

test('turns a failed onboarding into a warning and goes on', async () => {
  const { apiCalls, calls, run } = world({
    cloudflare: {
      failures: {
        onboardSending: new CloudflareError({
          kind: 'notFound',
          message: 'HTTP 404'
        })
      }
    }
  })
  const result = await Effect.runPromise(run(config))

  expect(result.applied).toEqual(true)
  expect(result.warnings).toEqual([
    `Sending is not set up for acme.dev yet. Receiving works. Finish the step at ${sendingLink}, then run deploy again.`
  ])
  expect(calls.indexOf('setCatchAll acme.dev')).toBeLessThan(
    calls.indexOf('onboardSending acme.dev')
  )
  expect(apiCalls.appliedChanges.flat().length).toEqual(8)
})

test('keeps the Workers Paid message for that case', async () => {
  const { run } = world({
    cloudflare: {
      failures: {
        onboardSending: new CloudflareError({
          kind: 'paidPlanRequired',
          message: paidPlanMessage
        })
      }
    }
  })

  expect((await Effect.runPromise(run(config))).warnings).toEqual([
    paidPlanMessage
  ])
})

test('counts an already onboarded sending domain as done', async () => {
  const { run } = world({
    cloudflare: {
      failures: {
        onboardSending: new CloudflareError({
          kind: 'alreadyExists',
          message: 'exists'
        })
      }
    }
  })

  expect((await Effect.runPromise(run(config))).warnings).toEqual([])
})

// --- 5. removed people ------------------------------------------------------

const withOld: CurrentState = {
  ...deployed,
  people: [...deployed.people, { email: old, name: 'Old' }]
}

test('revokes removed people before anything else changes', async () => {
  const { apiCalls, calls, inspect, run } = world({
    api: { state: Option.some(withOld), version: Option.some('0.0.0-old') },
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'a', id: 'application-0' }
      },
      accessPolicyEmails: [chris, sam, old],
      deployPolicyTokenId: 'token-9',
      domains: settledDomains,
      serviceTokens: [
        { clientId: 'stored-id', id: 'token-9', name: `courier-crow deploy ${hostname}` }
      ]
    }
  })

  await writeCredentials('stored-id')
  await Effect.runPromise(run(config))

  // The first writes: the policy, the sessions, the revocation, then the app.
  expect(
    calls.filter((call) =>
      /^(updateAccessPolicy|revokeAccessSessions|applyChanges|wrangler)/.test(call)
    )
  ).toEqual([
    'updateAccessPolicy application-0 policy-seed',
    'revokeAccessSessions old@example.com',
    'applyChanges 1',
    expect.stringContaining('wrangler applyMigrations'),
    expect.stringContaining('wrangler deploy')
  ])
  expect(inspect.revokedSessions).toEqual(['old@example.com'])
  expect(apiCalls.appliedChanges).toEqual([
    [{ _tag: 'RemovePerson', email: old }]
  ])
})

test('warns when the open sessions of a removed person cannot be ended', async () => {
  const { run } = world({
    api: { state: Option.some(withOld), version: Option.some(appVersion) },
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'a', id: 'application-0' }
      },
      accessPolicyEmails: [chris, sam, old],
      domains: settledDomains,
      failures: { revokeAccessSessions: forbidden }
    }
  })
  const result = await Effect.runPromise(run(config))

  expect(result.warnings).toEqual([sessionsForbidden])
  expect(result.applied).toEqual(true)
})

test('computes the plan again when the deploy credentials were recreated', async () => {
  const { apiCalls, lines, run } = world({
    api: { state: Option.some(deployed), version: Option.none() },
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'a', id: 'application-0' }
      },
      domains: settledDomains
    },
    stateNeedsDeploy: true,
    terminal: { answers: ['yes', 'yes'] }
  })

  await Effect.runPromise(run(config, { yes: false }))

  const headerAt = lines.indexOf(
    'Deploy credentials were recreated, so the plan was computed again:'
  )

  expect(headerAt).toBeGreaterThan(0)
  expect(lines.filter((line) => line.startsWith('? Apply'))).toEqual([
    '? Apply these changes? (yes/no)',
    '? Apply these changes? (yes/no)'
  ])
  // The first plan was computed against an empty state: all mail changes.
  // The second one sees the real state: none.
  expect(lines[0]).toContain('+ add mailbox hello@acme.dev')
  expect(lines[headerAt + 1]).not.toContain('+ add mailbox')
  expect(apiCalls.appliedChanges).toEqual([])
})

test('asks again after new credentials unless --yes is given', async () => {
  const { lines, run } = world({
    api: { state: Option.some(deployed), version: Option.none() },
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'a', id: 'application-0' }
      },
      domains: settledDomains
    },
    stateNeedsDeploy: true
  })

  await Effect.runPromise(run(config, { yes: true }))

  expect(lines).toContain(
    'Deploy credentials were recreated, so the plan was computed again:'
  )
  expect(lines.filter((line) => line.startsWith('? '))).toEqual([])
})

async function writeCredentials(clientId: string) {
  await mkdir(join(directory, '.courier-crow'), { recursive: true })
  await writeFile(
    join(directory, '.courier-crow', 'credentials.json'),
    JSON.stringify({ clientId, clientSecret: 'stored-secret' })
  )
}

// --- 6. resources and foreign Workers ---------------------------------------

test('shows what will be created in the plan', async () => {
  const { lines, run } = world()

  await Effect.runPromise(run(config))

  expect(lines[0]).toContain('  + create database courier-crow')
  expect(lines[0]).toContain('  + create bucket courier-crow')
  expect(lines[0]).toContain(
    '  + create Access application for mail.acme.dev'
  )
})

test('shows what will be reused in the plan', async () => {
  const { lines, run } = world({
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'a', id: 'application-0' }
      },
      buckets: ['courier-crow'],
      databases: ['courier-crow']
    }
  })

  await Effect.runPromise(run(config))

  expect(lines[0]).toContain('  ~ use existing database courier-crow')
  expect(lines[0]).toContain('  ~ use existing bucket courier-crow')
  expect(lines[0]).toContain(
    '  ~ use existing Access application for mail.acme.dev'
  )
})

const foreignWorker =
  'A Worker named courier-crow already exists in this account and is not a Courier Crow app. Deploying would replace it. Run deploy with --take-over to replace it, or rename that Worker.'

test('blocks when a Worker named courier-crow is not ours', async () => {
  const { calls, run } = world({ cloudflare: { workers: ['courier-crow'] } })

  expect(await Effect.runPromise(Effect.flip(run(config)))).toEqual(
    new DeployBlocked({ message: foreignWorker })
  )
  expect(calls.some((call) => call.startsWith('create'))).toEqual(false)
})

test('replaces a foreign Worker with --take-over and says so', async () => {
  const { lines, run } = world({ cloudflare: { workers: ['courier-crow'] } })
  const result = await Effect.runPromise(run(config, { takeOver: true }))

  expect(result.applied).toEqual(true)
  expect(lines[0]).toContain('  ~ replace existing Worker courier-crow')
})

test('does not block a Worker of ours that does not answer yet', async () => {
  const { run } = world({
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'a', id: 'application-0' }
      },
      workers: ['courier-crow']
    }
  })

  expect((await Effect.runPromise(run(config))).applied).toEqual(true)
})

// --- 7. safe to run again ---------------------------------------------------

test('runs again after createAccessPolicy failed once', async () => {
  const { calls, inspect, layer, run } = world({
    cloudflare: {
      failuresOnCall: {
        createAccessPolicy: {
          call: 1,
          error: new CloudflareError({ kind: 'other', message: 'Boom.' })
        }
      }
    }
  })

  expect(await Effect.runPromise(Effect.flip(run(config)))).toBeInstanceOf(
    CloudflareError
  )
  await Effect.runPromise(run(config))

  expect(calls.filter((call) => call === 'createDatabase courier-crow')).toHaveLength(1)
  expect(inspect.databases?.size).toEqual(1)
  expect(inspect.buckets?.size).toEqual(1)
  expect(inspect.applications?.size).toEqual(1)
  expect(inspect.policies?.map((policy) => policy.name).sort()).toEqual([
    'Courier Crow deploy',
    'Courier Crow people'
  ])
  // The token of the failed run was an orphan and is gone.
  expect(inspect.tokens?.size).toEqual(1)
  expect(await planWithoutPeople(layer, config)).toEqual(noPlan)
})

const noPlan = {
  app: 'unchanged' as const,
  cloudflare: [],
  mail: [],
  resources: []
}

// The whole plan, as a third plan after two runs would show it.
async function planWithoutPeople(
  layer: ReturnType<typeof world>['layer'],
  target: MailConfig
) {
  const plan = await Effect.runPromise(
    buildPlan(target, { appVersion, takeOver: false }).pipe(
      Effect.provide(layer)
    )
  )

  return {
    app: plan.app,
    cloudflare: plan.cloudflare,
    mail: plan.mail,
    resources: plan.resources
  }
}


test('runs again after mail batch 2 of 3 failed', async () => {
  // 402 changes: a domain, a person, and a mailbox and its access each.
  const many = await Effect.runPromise(
    validateMailConfig({
      app: { hostname },
      domains: {
        'acme.dev': {
          mailboxes: Object.fromEntries(
            Array.from({ length: 200 }, (_, index) => [
              `box${index}`,
              { people: ['chris'] }
            ])
          )
        }
      },
      people: { chris: { email: 'chris@example.com', name: 'Chris' } }
    })
  )
  const { calls, inspect, layer, run } = world({
    api: {
      applyFailureOnCall: {
        call: 2,
        error: new MailboxApiError({ message: 'The API said no.' })
      }
    }
  })

  expect(
    (await Effect.runPromise(Effect.flip(run(many)))).message
  ).toContain('(batch 2 of 3)')
  await Effect.runPromise(run(many))

  expect(calls.filter((call) => call === 'createDatabase courier-crow')).toHaveLength(1)
  expect(inspect.databases?.size).toEqual(1)
  expect(inspect.buckets?.size).toEqual(1)
  expect(inspect.applications?.size).toEqual(1)
  expect(inspect.policies?.map((policy) => policy.name).sort()).toEqual([
    'Courier Crow deploy',
    'Courier Crow people'
  ])
  expect(inspect.tokens?.size).toEqual(1)
  expect(await planWithoutPeople(layer, many)).toEqual(noPlan)
})

test('runs again after deleting the second of two MX records failed', async () => {
  const { calls, layer, run } = world({
    cloudflare: {
      domains: {
        'acme.dev': { foreignMxHosts: ['a.example.net', 'b.example.net'] }
      },
      failuresOnCall: {
        deleteDnsRecord: {
          call: 2,
          error: new CloudflareError({ kind: 'other', message: 'Boom.' })
        }
      }
    }
  })

  expect(
    await Effect.runPromise(Effect.flip(run(config, { takeOver: true })))
  ).toBeInstanceOf(CloudflareError)
  await Effect.runPromise(run(config, { takeOver: true }))

  expect(calls.filter((call) => call === 'createDatabase courier-crow')).toHaveLength(1)
  // The first run deleted record a and failed on b. Record a is gone, so the
  // plan of the second run lists only b, and b is deleted this time. (The
  // path of a record that is gone at delete time has its own test above.)
  expect(
    calls.filter((call) => call.startsWith('deleteDnsRecord'))
  ).toEqual([
    'deleteDnsRecord acme.dev mx-acme.dev-0',
    'deleteDnsRecord acme.dev mx-acme.dev-1',
    'deleteDnsRecord acme.dev mx-acme.dev-1'
  ])
  expect(await planWithoutPeople(layer, config)).toEqual(noPlan)
})

// --- 9. confirmation --------------------------------------------------------

test('needs --yes when stdin is not a terminal', async () => {
  const { run } = world({ terminal: { stdinIsTerminal: false } })

  expect(
    (await Effect.runPromise(Effect.flip(run(config, { yes: false })))).message
  ).toEqual('Run deploy with --yes to apply changes without a prompt.')
})

test('accepts yes in any case after trimming', async () => {
  const { run } = world({ terminal: { answers: ['  YES '] } })

  expect((await Effect.runPromise(run(config, { yes: false }))).applied).toEqual(true)
})

test('stops without a change when the input ends', async () => {
  const { calls, run } = world({ terminal: { answers: [] } })
  const result = await Effect.runPromise(run(config, { yes: false }))

  expect(result.applied).toEqual(false)
  expect(calls.some((call) => call.startsWith('create'))).toEqual(false)
})

test('--yes with an empty plan changes nothing', async () => {
  const { calls, run } = world({
    api: { state: Option.some(deployed), version: Option.some(appVersion) },
    cloudflare: { accessPolicyEmails: [chris, sam], domains: settledDomains }
  })
  const result = await Effect.runPromise(run(config, { yes: true }))

  expect(result.applied).toEqual(false)
  expect(afterChecks(calls)).toEqual([
    'version',
    'currentState',
    'domainSetup acme.dev',
    'accessPolicyEmails',
    'accessApplicationSettings mail.acme.dev',
    'serviceTokens',
    'mailboxApplications',
    'findQueue courier-crow',
    'deliverySubscriptions queue-courier-crow'
  ])
})

// --- 10. waiting for the app ------------------------------------------------

test('stops waiting at the deadline even when the app never answers', async () => {
  const calls: string[] = []
  let deployedNow = false
  const layer = Layer.mergeAll(
    CloudflareFake({}, calls),
    Layer.succeed(
      MailboxApi,
      MailboxApi.of({
        applyChanges: () => Effect.void,
        currentState: () => Effect.succeed(Option.none()),
        hasSeriesProviderKey: () => Effect.succeed(Option.none()),
        purgeMailbox: () =>
          Effect.succeed({ deletedMessages: 0, isFinished: true }),
        version: () =>
          deployedNow ? Effect.never : Effect.succeed(Option.none())
      })
    ),
    TerminalFake(),
    WranglerFake({ onDeploy: () => (deployedNow = true) }, calls)
  )

  expect(
    await Effect.runPromise(
      deploy(config, {
        accountId: 'acct',
        appWait: { everyMilliseconds: 5, upToMilliseconds: 50 },
        bundleDirectory,
        directory,
        takeOver: false,
        yes: true
      }).pipe(Effect.flip, Effect.provide(layer))
    )
  ).toEqual(
    new MailboxApiError({
      message:
        'The Courier Crow app was deployed but is not answering at mail.acme.dev yet. DNS for a new hostname can take a few minutes. Run deploy again.'
    })
  )
})

// --- 12. incomplete bundle --------------------------------------------------

test('checks the bundle before any Cloudflare write', async () => {
  await rm(join(bundleDirectory, 'worker', 'worker.js'))

  const { calls, run } = world()
  const error = await Effect.runPromise(Effect.flip(run(config)))

  expect(error).toEqual(
    new DeployFailed({
      message: `The couriercrow package is incomplete (missing ${join(bundleDirectory, 'worker', 'worker.js')}). Reinstall it with bun add couriercrow and run deploy again.`
    })
  )
  expect(
    calls.some((call) => /^(create|wrangler|enable|set)/.test(call))
  ).toEqual(false)
})

// --- 15 and 16. deploy tokens ----------------------------------------------

test('deletes deploy tokens that no policy uses before creating a new one', async () => {
  const { calls, inspect, run } = world({
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'a', id: 'application-0' }
      },
      deployPolicyTokenId: 'used-1',
      serviceTokens: [
        { clientId: 'c1', id: 'orphan-1', name: `courier-crow deploy ${hostname}` },
        { clientId: 'c2', id: 'used-1', name: `courier-crow deploy ${hostname}` },
        { clientId: 'c3', id: 'other-1', name: 'someone else' }
      ]
    }
  })

  await Effect.runPromise(run(config))

  expect(calls).toContain('deleteServiceToken orphan-1')
  expect(calls).not.toContain('deleteServiceToken used-1')
  expect(calls).not.toContain('deleteServiceToken other-1')
  expect(
    calls.indexOf('deleteServiceToken orphan-1')
  ).toBeLessThan(calls.indexOf(`createServiceToken courier-crow deploy ${hostname}`))
  expect([...(inspect.tokens?.keys() ?? [])].sort()).toEqual([
    'other-1',
    'token-1',
    'used-1'
  ])
})

test('keeps stored credentials that match the deploy policy', async () => {
  await writeCredentials('stored-id')

  const { calls, run } = world({
    api: { version: Option.some('0.0.0-old') },
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'a', id: 'application-0' }
      },
      deployPolicyTokenId: 'token-9',
      serviceTokens: [
        { clientId: 'stored-id', id: 'token-9', name: `courier-crow deploy ${hostname}` }
      ]
    }
  })

  await Effect.runPromise(run(config))

  expect(calls.some((call) => call.startsWith('createServiceToken'))).toEqual(false)
})

test('replaces stored credentials that the deploy policy does not know', async () => {
  await writeCredentials('stored-id')

  const { calls, lines, run } = world({
    api: { version: Option.some('0.0.0-old') },
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'a', id: 'application-0' }
      },
      deployPolicyTokenId: 'token-8',
      serviceTokens: [
        { clientId: 'stored-id', id: 'token-9', name: `courier-crow deploy ${hostname}` },
        { clientId: 'other', id: 'token-8', name: `courier-crow deploy ${hostname}` }
      ]
    },
    logTerminal: false
  })

  await Effect.runPromise(run(config))

  expect(calls).toContain(`createServiceToken courier-crow deploy ${hostname}`)
  expect(lines).toContain(
    'Created new deploy credentials because the saved ones do not match the Access policy.'
  )
})

// --- 19. removals and print order ------------------------------------------

test('stops receiving for a removed domain and archives its mailboxes', async () => {
  const oldDomain = Schema.decodeUnknownSync(DomainName)('old.io')
  const oldBox = Schema.decodeUnknownSync(EmailAddress)('hi@old.io')
  const { apiCalls, calls, run } = world({
    api: {
      state: Option.some({
        apps: [],
        domains: [domain, oldDomain],
        mailboxes: [
          ...deployed.mailboxes,
          { address: oldBox, domain: oldDomain, people: [chris], state: 'active' as const }
        ],
        people: deployed.people,
        seriesProvider: null
      }),
      version: Option.some(appVersion)
    },
    cloudflare: {
      accessPolicyEmails: [chris, sam],
      domains: {
        ...settledDomains,
        'old.io': { catchAllPointsToWorker: true }
      }
    }
  })

  await Effect.runPromise(run(config))

  expect(calls).toContain('disableCatchAll old.io')
  expect(calls.some((call) => /^(deleteDnsRecord|deleteRoutingRule)/.test(call))).toEqual(false)
  // Chris is still in the config, so he keeps reading the archived mailbox.
  expect(apiCalls.appliedChanges).toEqual([
    [
      { _tag: 'ArchiveMailbox', address: oldBox },
      { _tag: 'RemoveDomain', domain: oldDomain }
    ]
  ])
})

// --- recreated credentials: removals of the recomputed plan ----------------

test('ends sessions and revokes first for people removed in the recomputed plan', async () => {
  const { apiCalls, calls, run } = world({
    api: { state: Option.some(withOld), version: Option.none() },
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'a', id: 'application-0' }
      }
    },
    stateNeedsDeploy: true
  })

  await Effect.runPromise(run(config))

  const deployedAt = calls.findIndex((call) => call.startsWith('wrangler deploy'))
  const revokedAt = calls.indexOf('revokeAccessSessions old@example.com')
  const postedAt = calls.indexOf('applyChanges 1')
  const routingAt = calls.indexOf('enableRouting acme.dev')

  expect(deployedAt).toBeGreaterThan(0)
  expect(revokedAt).toBeGreaterThan(deployedAt)
  expect(postedAt).toBeGreaterThan(revokedAt)
  expect(routingAt).toBeGreaterThan(postedAt)
  expect(apiCalls.appliedChanges).toEqual([
    [{ _tag: 'RemovePerson', email: old }]
  ])
})

// --- warnings are printed when they happen ----------------------------------

const sessionsForbidden =
  "Could not end old@example.com's open sessions (the API token needs Account > Zero Trust > Edit). They lose access to mail now, but stay signed in to the app until their session expires."

test('prints a warning at once, so a later failure does not lose it', async () => {
  const { lines, run } = world({
    api: {
      applyFailure: new MailboxApiError({ message: 'The API said no.' }),
      state: Option.some(withOld),
      version: Option.some(appVersion)
    },
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'a', id: 'application-0' }
      },
      accessPolicyEmails: [chris, sam, old],
      domains: settledDomains,
      failures: { revokeAccessSessions: forbidden }
    }
  })

  expect(await Effect.runPromise(Effect.flip(run(config)))).toBeInstanceOf(
    MailboxApiError
  )
  expect(lines).toContain(sessionsForbidden)
})

test('names the permission only when the sessions call was forbidden', async () => {
  const { run } = world({
    api: { state: Option.some(withOld), version: Option.some(appVersion) },
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'a', id: 'application-0' }
      },
      accessPolicyEmails: [chris, sam, old],
      domains: settledDomains,
      failures: {
        revokeAccessSessions: new CloudflareError({
          kind: 'other',
          message: 'Boom\x1b[2J'
        })
      }
    }
  })

  expect((await Effect.runPromise(run(config))).warnings).toEqual([
    "Could not end old@example.com's open sessions: Boom?[2J. They lose access to mail now, but stay signed in to the app until their session expires."
  ])
})

test('sends warnings to stderr and plan lines to stdout', async () => {
  const { entries, run } = world({
    api: { state: Option.some(withOld), version: Option.some(appVersion) },
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'a', id: 'application-0' }
      },
      accessPolicyEmails: [chris, sam, old],
      domains: settledDomains,
      failures: { revokeAccessSessions: forbidden }
    }
  })

  await Effect.runPromise(run(config))

  expect(entries.filter((entry) => entry.stream === 'stderr')).toEqual([
    { stream: 'stderr', text: sessionsForbidden }
  ])
  expect(entries[0]?.stream).toEqual('stdout')
  expect(
    entries.some((entry) => entry.stream === 'stdout' && entry.text === sessionsForbidden)
  ).toEqual(false)
})

test('declining the second question revokes nothing and posts nothing', async () => {
  const { apiCalls, calls, lines, run } = world({
    api: { state: Option.some(withOld), version: Option.none() },
    cloudflare: {
      accessApplications: {
        [hostname]: { audience: 'a', id: 'application-0' }
      }
    },
    stateNeedsDeploy: true,
    terminal: { answers: ['yes', 'no'] }
  })
  const result = await Effect.runPromise(run(config, { yes: false }))

  expect(result.applied).toEqual(false)
  expect(lines.at(-1)).toContain('Stopped.')
  expect(calls.some((call) => call.startsWith('revokeAccessSessions'))).toEqual(false)
  expect(calls.some((call) => call.startsWith('applyChanges'))).toEqual(false)
  expect(apiCalls.appliedChanges).toEqual([])
})

test('prints no control characters from the hostname in a token name', async () => {
  const { run } = world({
    cloudflare: {
      serviceTokens: [
        { clientId: 'c', id: 'token-7', name: 'courier-crow deploy old\x1b[2J.acme.dev' }
      ],
      workers: ['courier-crow']
    }
  })

  expect(
    (await Effect.runPromise(Effect.flip(run(config)))).message
  ).toContain('deployed at old?[2J.acme.dev.')
})

// --- take-over check for every domain --------------------------------------

test('checks for new records even when routing and the catch-all are set', async () => {
  const { calls, inspect, run } = world({
    api: { state: Option.some(deployed), version: Option.some(appVersion) },
    cloudflare: {
      accessPolicyEmails: [chris, sam],
      domains: {
        'acme.dev': {
          catchAllPointsToWorker: true,
          foreignMxHosts: ['aspmx.l.google.com'],
          routingEnabled: true,
          sendingOnboarded: true
        }
      }
    },
    terminal: {
      answers: ['yes'],
      onAsk: () => {
        inspect.addMxRecord?.('acme.dev', 'late.example.net')
      }
    }
  })

  expect(
    await Effect.runPromise(Effect.flip(run(config, { takeOver: true, yes: false })))
  ).toEqual(
    new DeployBlocked({
      message:
        'acme.dev changed while you were confirming: new MX records or routing rules appeared. Run deploy --take-over again to see and confirm them.'
    })
  )
  expect(calls).toContain('deleteDnsRecord acme.dev mx-acme.dev-0')
})

// --- the plan names the rules it removes -----------------------------------

test('lists each routing rule that will be removed', async () => {
  const { lines, run } = world({
    cloudflare: { domains: { 'acme.dev': { foreignRoutingRuleCount: 2 } } }
  })

  await Effect.runPromise(run(config, { takeOver: true }))

  expect(lines[0]).toContain('  - remove routing rule: mail for rule-acme.dev-0')
  expect(lines[0]).toContain('  - remove routing rule: mail for rule-acme.dev-1')
})

// --- a Courier Crow app at another hostname --------------------------------------

test('says that a Courier Crow app is deployed at another hostname', async () => {
  const { run } = world({
    cloudflare: {
      serviceTokens: [
        { clientId: 'c', id: 'token-7', name: 'courier-crow deploy old.acme.dev' }
      ],
      workers: ['courier-crow']
    }
  })

  expect(
    (await Effect.runPromise(Effect.flip(run(config)))).message
  ).toEqual(
    'A Courier Crow app is already deployed at old.acme.dev. Changing app.hostname moves the app; run deploy with --take-over to replace the Worker and set up mail.acme.dev.'
  )
  expect((await Effect.runPromise(run(config, { takeOver: true }))).applied).toEqual(true)
})

test('moving the app to another hostname removes what Courier Crow left at the old one, and nothing else', async () => {
  const { calls, inspect, run } = world({
    cloudflare: {
      accessApplicationFields: {
        'other.acme.dev': { name: 'Something else' },
        'old.acme.dev': { name: 'Courier Crow' }
      },
      accessApplications: {
        'old.acme.dev': { audience: 'audience-old', id: 'application-old' },
        'other.acme.dev': { audience: 'audience-other', id: 'application-other' }
      },
      serviceTokens: [
        { clientId: 'c1', id: 'token-deploy-old', name: 'courier-crow deploy old.acme.dev' },
        { clientId: 'c2', id: 'token-shop-old', name: 'courier-crow app shop old.acme.dev' },
        { clientId: 'c3', id: 'token-other', name: 'something else' },
        { clientId: 'c4', id: 'token-other-app', name: 'courier-crow apps backup' }
      ],
      workers: ['courier-crow']
    },
    logTerminal: true
  })

  const result = await Effect.runPromise(run(config, { takeOver: true }))
  const plan = calls.find((line) => line.startsWith('App\n')) ?? ''

  expect(result.applied).toEqual(true)
  expect(plan).toContain('Apps\n  ~ apps get new credentials (the app moves to mail.acme.dev)')
  expect(plan).toContain(
    [
      '  - remove the Access application of old.acme.dev',
      '  - delete the service token courier-crow app shop old.acme.dev',
      '  - delete the service token courier-crow deploy old.acme.dev'
    ].join('\n')
  )
  expect([...(inspect.applications?.keys() ?? [])].sort()).toEqual([
    'mail.acme.dev',
    'other.acme.dev'
  ])
  expect(
    [...(inspect.tokens?.values() ?? [])].map((token) => token.name).sort()
  ).toEqual(['courier-crow apps backup', 'courier-crow deploy mail.acme.dev', 'something else'])
})

test('a move that stopped halfway is finished by the next deploy, once the app answers at its new hostname', async () => {
  const { calls, inspect, run } = world({
    api: { state: Option.some(deployed), version: Option.some(appVersion) },
    cloudflare: {
      ...settled,
      accessApplicationFields: {
        'old.acme.dev': { name: 'Courier Crow' },
        'other.acme.dev': { name: 'Something else' }
      },
      accessApplications: {
        ...settled.accessApplications,
        'old.acme.dev': { audience: 'audience-old', id: 'application-old' },
        'other.acme.dev': { audience: 'audience-other', id: 'application-other' }
      },
      serviceTokens: [
        { clientId: 'c1', id: 'token-deploy-old', name: 'courier-crow deploy old.acme.dev' },
        { clientId: 'c2', id: 'token-shop-old', name: 'courier-crow app shop old.acme.dev' },
        { clientId: 'c3', id: 'token-other', name: 'something else' }
      ]
    },
    logTerminal: true
  })

  const result = await Effect.runPromise(run(config))
  const plan = calls.find((line) => line.startsWith('Access to the app\n')) ?? ''

  expect({
    applications: [...(inspect.applications?.keys() ?? [])].sort(),
    applied: result.applied,
    plan,
    tokens: [...(inspect.tokens?.values() ?? [])].map((token) => token.name).sort()
  }).toEqual({
    applications: ['mail.acme.dev', 'other.acme.dev'],
    applied: true,
    plan: [
      'Access to the app',
      '  - remove the Access application of old.acme.dev',
      '  - delete the service token courier-crow app shop old.acme.dev',
      '  - delete the service token courier-crow deploy old.acme.dev'
    ].join('\n'),
    tokens: ['something else']
  })

  // The next deploy finds nothing left to do.
  const again = world({
    api: { state: Option.some(deployed), version: Option.some(appVersion) },
    cloudflare: settled,
    logTerminal: true
  })

  await Effect.runPromise(again.run(config))
  expect(again.calls).toContain('No changes. Everything matches mail.config.ts.')
})

test('prints the plan before the first change', async () => {
  const { calls, run } = world({ logTerminal: true })

  await Effect.runPromise(run(config))

  const printed = calls.findIndex((call) => call.includes('+ deploy the Courier Crow app'))
  const firstWrite = calls.findIndex((call) => call.startsWith('createDatabase'))

  expect(printed).toBeGreaterThanOrEqual(0)
  expect(printed).toBeLessThan(firstWrite)
})

// --- 20. a mailbox that is being purged ---------------------------------------

function withPurging(address: string): CurrentState {
  return {
    ...deployed,
    mailboxes: [
      ...deployed.mailboxes.map((mailbox) =>
        mailbox.address === address
          ? { ...mailbox, people: [], state: 'purging' as const }
          : mailbox
      ),
      ...(deployed.mailboxes.some((mailbox) => mailbox.address === address)
        ? []
        : [
            {
              address: Schema.decodeUnknownSync(EmailAddress)(address),
              domain,
              people: [],
              state: 'purging' as const
            }
          ])
    ]
  }
}

const settled = {
  accessApplications: { [hostname]: { audience: 'a', id: 'application-0' } },
  accessPolicyEmails: [chris, sam],
  domains: settledDomains
}

test('shows a mailbox that is being purged and plans nothing for it', async () => {
  const { calls, run } = world({
    api: { state: Option.some(withPurging('old@acme.dev')), version: Option.some(appVersion) },
    cloudflare: settled,
    logTerminal: true
  })
  const result = await Effect.runPromise(run(config))

  expect(result.plan.mail).toEqual([])
  expect(calls.find((line) => line.startsWith('acme.dev'))).toEqual(
    'acme.dev\n  ! old@acme.dev is being purged. Run bunx couriercrow purge old@acme.dev again to finish.'
  )
  expect(calls.some((line) => line.startsWith('applyChanges'))).toEqual(false)
})

test('blocks a deploy before any change when a mailbox in the config is being purged', async () => {
  const { calls, run } = world({
    api: {
      state: Option.some({
        ...withPurging('hello@acme.dev'),
        people: [...deployed.people, { email: old, name: 'Old' }]
      }),
      version: Option.some(appVersion)
    },
    cloudflare: settled,
    logTerminal: true
  })
  const error = await Effect.runPromise(Effect.flip(run(config)))

  expect(error).toEqual(
    new DeployBlocked({
      message:
        'hello@acme.dev is in mail.config.ts but is being purged. Finish the purge with bunx couriercrow purge hello@acme.dev, or remove it from the config.'
    })
  )
  expect(
    calls.filter(
      (line) =>
        line.startsWith('applyChanges') ||
        line.startsWith('revokeAccessSessions') ||
        line.startsWith('update')
    )
  ).toEqual([])
})

test('names the zone permissions when deleting a routing rule is forbidden', async () => {
  const { run } = world({
    cloudflare: {
      domains: { 'acme.dev': { foreignRoutingRuleCount: 1 } },
      failures: { deleteRoutingRule: forbidden }
    }
  })

  expect(
    await Effect.runPromise(Effect.flip(run(config, { takeOver: true })))
  ).toEqual(
    new CloudflareError({
      kind: 'forbidden',
      message: missingPermissionMessage(domain)
    })
  )
})
