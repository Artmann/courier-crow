import type { ConfigError, MailConfig } from '@couriercrow/core'
import { Effect, Option, Result } from 'effect'

import { Cloudflare, CloudflareError } from './cloudflare/cloudflare-client'
import type { Zone } from './cloudflare/cloudflare-client'
import { existingSetupMessage, hasExistingSetup } from './cloudflare/cloudflare-state'
import { MailboxApi } from './mailbox-api'
import { permissions, tokenSteps } from './permissions'
import { printable } from './printable'
import { bunVersionProblem } from './runtime'

// crow doctor: read-only checks, one line each, with what to do when one
// fails. crow deploy runs the Cloudflare checks first and stops on a failure.

// fail: deploy cannot work until it is fixed. warn: deploy works, but
// something needs attention. skip: not checked, or nothing to check yet.
export type CheckMark = 'fail' | 'pass' | 'skip' | 'warn'

export interface Check {
  mark: CheckMark
  text: string
  // The fix is a token: crow doctor prints how to create one after the
  // lines.
  tokenSteps?: true
}

const symbols: Record<CheckMark, string> = { fail: '✗', pass: '✓', skip: '-', warn: '!' }

export function formatCheck(check: Check): string {
  return `${symbols[check.mark]} ${check.text}`
}

export function hasFailed(checks: readonly Check[]): boolean {
  return checks.some((check) => check.mark === 'fail')
}

export const doctorFailedMessage =
  'Some checks failed. Fix what the ✗ lines say, then run crow doctor again.'

// What crow doctor prints: a line per check, then how to create a token
// when a line asks for one.
export function doctorLines(checks: readonly Check[]): string[] {
  return [
    ...checks.map(formatCheck),
    ...(checks.some((check) => check.tokenSteps === true) ? ['', ...tokenSteps] : [])
  ]
}

// Whether the config loads and the app bundle is there.
export function configCheck(loaded: Result.Result<MailConfig, ConfigError>): Check {
  return Result.isSuccess(loaded) ? pass('mail.config.ts is valid') : fail(loaded.failure.message)
}

export function bundleCheck(version: Result.Result<string, { message: string }>): Check {
  return Result.isSuccess(version)
    ? pass(`The app bundle is built (${version.success})`)
    : fail(version.failure.message)
}

const pass = (text: string): Check => ({ mark: 'pass', text })
const fail = (text: string): Check => ({ mark: 'fail', text })
const tokenFail = (text: string): Check => ({ mark: 'fail', text, tokenSteps: true })
const warn = (text: string): Check => ({ mark: 'warn', text })
const skip = (text: string): Check => ({ mark: 'skip', text })

export const zeroTrustLink = 'https://one.dash.cloudflare.com/'

// Bun, and the two variables the Cloudflare checks need.
export function localChecks(
  bunVersion: string,
  environment: Readonly<Record<string, string | undefined>>
): Check[] {
  const tooOld = bunVersionProblem(bunVersion)
  const isSet = (name: string) => (environment[name] ?? '') !== ''

  return [
    tooOld === undefined ? pass(`Bun ${bunVersion}`) : fail(tooOld),
    isSet('CLOUDFLARE_API_TOKEN')
      ? pass('CLOUDFLARE_API_TOKEN is set')
      : tokenFail(
          'CLOUDFLARE_API_TOKEN is not set. Create a token with the steps below, then put it in .env in this folder or export it.'
        ),
    isSet('CLOUDFLARE_ACCOUNT_ID')
      ? pass('CLOUDFLARE_ACCOUNT_ID is set')
      : fail(
          'CLOUDFLARE_ACCOUNT_ID is not set. Copy it from the overview page of any domain in the Cloudflare dashboard (under API) into .env, or export it.'
        )
  ]
}

export interface AccountCheckOptions {
  // The build id of the bundle this command line carries, compared with the
  // running app's. Undefined when the bundle could not be read.
  appVersion: string | undefined
  // Deploy deploys the app and checks RESEND_API_KEY itself, so it leaves
  // those two out.
  forDeploy: boolean
}

function couldNotCheck(what: string, error: CloudflareError): Check {
  return fail(`Could not check ${what}: ${printable(error.message)}`)
}

// The zone of the first domain in the config, for the zone permissions.
function firstZone(config: MailConfig | undefined) {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    // The keys of config.domains are domain names.
    const domain = (Object.keys(config?.domains ?? {}) as Zone['domain'][])[0]

    if (domain === undefined || config === undefined) {
      return undefined
    }

    const id = yield* cloudflare
      .zoneIdOf(domain)
      .pipe(Effect.catch(() => Effect.succeed(Option.none<string>())))
    const zone: Zone | undefined = Option.isSome(id) ? { domain, id: id.value } : undefined

    return zone
  })
}

function permissionChecks(zone: Zone | undefined) {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    const checks: Check[] = []

    for (const permission of permissions) {
      if (permission.scope === 'zone' && zone === undefined) {
        checks.push(
          skip(
            `${permission.name} was not checked: no domain in mail.config.ts is a zone in this account yet.`
          )
        )

        continue
      }

      const probed = yield* cloudflare.probePermission(permission.area, zone).pipe(Effect.result)

      if (probed._tag === 'Success') {
        checks.push(pass(permission.name))
      } else if (probed.failure.kind !== 'forbidden') {
        checks.push(couldNotCheck(permission.name, probed.failure))
      } else if (permission.scope === 'zone' && zone !== undefined) {
        checks.push(
          tokenFail(
            `${permission.name} is missing for ${zone.domain}. Edit the token under My Profile > API Tokens: add the permission, and include ${zone.domain} under Zone Resources.`
          )
        )
      } else {
        checks.push(
          tokenFail(
            `${permission.name} is missing. Edit the token under My Profile > API Tokens and add it.`
          )
        )
      }
    }

    return checks
  })
}

function planCheck() {
  return Effect.gen(function* () {
    const plan = yield* (yield* Cloudflare).accountPlan().pipe(Effect.result)

    if (plan._tag === 'Failure') {
      return couldNotCheck("the account's plan", plan.failure)
    }

    switch (plan.success) {
      case 'paid':
        return pass('The account is on Workers Paid')
      case 'free':
        return fail(
          "The account is on the Workers Free plan. Courier Crow needs Workers Paid ($5 a month) for sending and for D1's query limits. Upgrade it under Workers & Pages > Plans in the Cloudflare dashboard, then run crow doctor again."
        )
      case 'unknown':
        return warn(
          "Could not read the account's plan: that needs the permission Account > Billing > Read, which the token does not need otherwise. Courier Crow needs Workers Paid ($5 a month); check the plan under Workers & Pages > Plans in the Cloudflare dashboard."
        )
    }
  })
}

function zeroTrustChecks() {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    const team = yield* cloudflare.accessTeamDomain().pipe(Effect.result)

    if (team._tag === 'Failure') {
      return [
        team.failure.kind === 'notFound'
          ? fail(
              `Cloudflare Zero Trust is not set up for this account. Open ${zeroTrustLink}, choose a team name (the free plan is enough), then run crow doctor again.`
            )
          : couldNotCheck('Zero Trust', team.failure)
      ]
    }

    const providers = yield* cloudflare.identityProviderCount().pipe(Effect.result)

    return [
      pass(`Zero Trust is set up (${printable(team.success)})`),
      providers._tag === 'Failure'
        ? couldNotCheck('the sign-in methods of Zero Trust', providers.failure)
        : providers.success === 0
          ? fail(
              `No sign-in method is set up in Zero Trust, so nobody could sign in to the app. Open ${zeroTrustLink} and add One-time PIN.`
            )
          : pass(
              providers.success === 1
                ? 'Zero Trust has a sign-in method'
                : `Zero Trust has ${providers.success} sign-in methods`
            )
    ]
  })
}

function domainChecks(config: MailConfig) {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    const checks: Check[] = []

    for (const domain of Object.keys(config.domains) as (keyof MailConfig['domains'])[]) {
      const setup = yield* cloudflare.domainSetup(domain).pipe(Effect.result)

      if (setup._tag === 'Failure') {
        checks.push(couldNotCheck(domain, setup.failure))
      } else if (setup.success.zoneId === null) {
        checks.push(
          fail(
            `${domain} is not a zone in this Cloudflare account. Add it to Cloudflare and point its nameservers there, then run crow doctor again.`
          )
        )
      } else if (!setup.success.catchAllPointsToWorker && hasExistingSetup(setup.success)) {
        checks.push(warn(existingSetupMessage(setup.success)))
      } else {
        checks.push(pass(`${domain} is a zone in this account`))
      }
    }

    return checks
  })
}

// The hostname is under a zone when it, or a name it ends in, is a zone.
function hostnameCheck(hostname: string) {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    const labels = hostname.split('.')

    for (let start = 0; start <= labels.length - 2; start += 1) {
      const name = labels.slice(start).join('.')
      const zone = yield* cloudflare.zoneIdOf(name).pipe(Effect.result)

      if (zone._tag === 'Failure') {
        return couldNotCheck(hostname, zone.failure)
      }

      if (Option.isSome(zone.success)) {
        return pass(`${hostname} is under ${name}, a zone in this account`)
      }
    }

    const parent = labels.slice(-2).join('.')

    return fail(
      `${hostname} is not under a domain in this Cloudflare account. Add ${parent} to Cloudflare first, or change app.hostname.`
    )
  })
}

function appChecks(config: MailConfig, appVersion: string | undefined) {
  return Effect.gen(function* () {
    const api = yield* MailboxApi
    const hostname = config.app.hostname
    const checks: Check[] = []
    const running = yield* api.version().pipe(Effect.result)

    if (running._tag === 'Failure') {
      checks.push(warn(`Could not read the version of the app at ${hostname}: ${running.failure.message}`))
    } else if (Option.isNone(running.success)) {
      checks.push(skip('The app is not deployed yet. crow deploy deploys it.'))
    } else if (appVersion !== undefined && running.success.value === appVersion) {
      checks.push(pass(`The app at ${hostname} runs this version (${appVersion})`))
    } else if (appVersion !== undefined) {
      checks.push(
        warn(
          `The app at ${hostname} runs ${printable(running.success.value)}; this command line has ${appVersion}. crow deploy updates it.`
        )
      )
    }

    const hasSeries = Object.values(config.apps ?? {}).some((app) => app.series !== undefined)

    if (hasSeries && running._tag === 'Success' && Option.isSome(running.success)) {
      const key = yield* api.hasSeriesProviderKey().pipe(Effect.result)

      if (key._tag === 'Failure') {
        checks.push(warn(`Could not check RESEND_API_KEY: ${key.failure.message}`))
      } else if (Option.isSome(key.success) && key.success.value) {
        checks.push(pass('RESEND_API_KEY is set'))
      } else {
        checks.push(warn('Series will not send until you run crow set-secret RESEND_API_KEY.'))
      }
    } else if (hasSeries) {
      checks.push(
        skip('RESEND_API_KEY was not checked: after the first deploy, run crow set-secret RESEND_API_KEY.')
      )
    }

    return checks
  })
}

// Everything that needs the token: the token, its permissions, the plan,
// Zero Trust, the domains and the hostname, and outside deploy the running
// app. Never fails: every problem is a line.
export function accountChecks(config: MailConfig | undefined, options: AccountCheckOptions) {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    const token = yield* cloudflare.verifyToken().pipe(Effect.result)

    if (token._tag === 'Failure') {
      return [
        couldNotCheck('the API token', token.failure),
        skip('The other Cloudflare checks need a token Cloudflare accepts.')
      ]
    }

    if (!token.success) {
      return [
        tokenFail(
          'Cloudflare rejected the API token. Create a new one with the steps below and put it in CLOUDFLARE_API_TOKEN.'
        ),
        skip('The other Cloudflare checks need a token Cloudflare accepts.')
      ]
    }

    const checks: Check[] = [pass('Cloudflare accepts the API token')]

    checks.push(...(yield* permissionChecks(yield* firstZone(config))))
    checks.push(yield* planCheck())
    checks.push(...(yield* zeroTrustChecks()))

    if (config !== undefined) {
      checks.push(...(yield* domainChecks(config)))
      checks.push(yield* hostnameCheck(config.app.hostname))

      if (!options.forDeploy) {
        checks.push(...(yield* appChecks(config, options.appVersion)))
      }
    }

    return checks
  })
}
