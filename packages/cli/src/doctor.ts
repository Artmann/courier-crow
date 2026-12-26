import type { ConfigError, MailConfig } from '@couriercrow/core'
import { Effect, Option, Result } from 'effect'

import { Cloudflare, CloudflareError } from './cloudflare/cloudflare-client'
import type { Zone } from './cloudflare/cloudflare-client'
import { existingSetupMessage, hasExistingSetup } from './cloudflare/cloudflare-state'
import { MailboxApi } from './mailbox-api'
import { needsEdit, permissionArea, permissions, tokenSteps } from './permissions'
import type { Permission } from './permissions'
import { printable } from './printable'
import { bunVersionProblem } from './runtime'

// crow doctor: read-only checks, one line each, with what to do when one
// fails. crow deploy runs the Cloudflare checks first and stops on a failure.

// fail: positively known to be wrong; deploy cannot work until it is fixed.
// unknown: could not be determined (an HTTP or decode problem, an answer
// not recognised); never blocks. warn: deploy works, but something needs
// attention. skip: not checked, or nothing to check yet.
export type CheckMark = 'fail' | 'pass' | 'skip' | 'unknown' | 'warn'

export interface Check {
  mark: CheckMark
  text: string
  // The fix is a token: crow doctor prints how to create one after the
  // lines.
  tokenSteps?: true
}

const symbols: Record<CheckMark, string> = {
  fail: '✗',
  pass: '✓',
  skip: '-',
  unknown: '?',
  warn: '!'
}

export function formatCheck(check: Check): string {
  return `${symbols[check.mark]} ${check.text}`
}

export function hasFailed(checks: readonly Check[]): boolean {
  return checks.some((check) => check.mark === 'fail')
}

export const doctorFailedMessage =
  'Some checks failed. Fix what the ✗ lines say, then run bunx couriercrow doctor again.'

// What crow doctor prints: a line per check, then how to create a token
// when a line asks for one.
export function doctorLines(checks: readonly Check[]): string[] {
  return [
    ...checks.map(formatCheck),
    ...(checks.some((check) => check.tokenSteps === true) ? ['', ...tokenSteps] : [])
  ]
}

// What deploy stops with: the failed lines, then the token steps when one
// of them asks for a token, as doctor prints them.
export function failedLines(checks: readonly Check[]): string[] {
  const failed = checks.filter((check) => check.mark === 'fail')

  return [
    ...failed.map(formatCheck),
    ...(failed.some((check) => check.tokenSteps === true) ? ['', ...tokenSteps] : [])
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
const unknown = (text: string): Check => ({ mark: 'unknown', text })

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

// Deploy deploys the app and checks RESEND_API_KEY itself, so it leaves
// those two out. Doctor reads the running app.
export type AccountCheckOptions =
  | { forDeploy: true }
  | {
      // The build id of the bundle this command line carries, compared with
      // the running app's. Undefined when the bundle could not be read.
      appVersion: string | undefined
      forDeploy: false
      // Whether this folder has deploy credentials (the file or the two
      // variables). Without them the app cannot be read at all.
      hasCredentials: boolean
    }

export const noCredentialsMessage =
  'Could not read the app: there are no deploy credentials in this folder.'

// An HTTP or decode problem: the check could not tell.
function couldNotCheck(what: string, error: { message: string }): Check {
  return unknown(`Could not check ${what}: ${printable(error.message)}`)
}

// The zone of a name: found, not a zone of this account, or the lookup
// failed.
type ZoneLookup =
  | { _tag: 'Found'; zone: Zone }
  | { _tag: 'None' }
  | { _tag: 'Unreadable'; error: CloudflareError; name: string }

// The zones the zone permissions are probed in, and the names whose zone
// could not be looked up.
interface ProbeZones {
  found: readonly Zone[]
  unreadable: readonly { error: CloudflareError; name: string }[]
}

// The zone with exactly this name.
function lookUpZone(name: string) {
  return Effect.gen(function* () {
    const id = yield* (yield* Cloudflare).zoneIdOf(name).pipe(Effect.result)
    // A name that zoneIdOf found is a zone's name, so a domain name.
    const lookup: ZoneLookup =
      id._tag === 'Failure'
        ? { _tag: 'Unreadable', error: id.failure, name }
        : Option.isSome(id.success)
          ? { _tag: 'Found', zone: { domain: name as Zone['domain'], id: id.success.value } }
          : { _tag: 'None' }

    return lookup
  })
}

// The zone a hostname is under: the hostname itself, or the nearest name it
// ends in, that is a zone.
function zoneOfHostname(hostname: string) {
  return Effect.gen(function* () {
    const labels = hostname.split('.')

    for (let start = 0; start <= labels.length - 2; start += 1) {
      const lookup = yield* lookUpZone(labels.slice(start).join('.'))

      if (lookup._tag === 'Unreadable') {
        const unreadable: ZoneLookup = { ...lookup, name: hostname }

        return unreadable
      }

      if (lookup._tag === 'Found') {
        return lookup
      }
    }

    const none: ZoneLookup = { _tag: 'None' }

    return none
  })
}

// Every zone the config uses: each mail domain's, and the app hostname's.
function zonesOf(config: MailConfig | undefined) {
  return Effect.gen(function* () {
    const lookups: ZoneLookup[] = []

    // The keys of config.domains are domain names.
    for (const domain of Object.keys(config?.domains ?? {})) {
      lookups.push(yield* lookUpZone(domain))
    }

    if (config !== undefined) {
      lookups.push(yield* zoneOfHostname(config.app.hostname))
    }

    const found = new Map<string, Zone>()
    const unreadable = new Map<string, { error: CloudflareError; name: string }>()

    for (const lookup of lookups) {
      if (lookup._tag === 'Found') {
        found.set(lookup.zone.domain, lookup.zone)
      } else if (lookup._tag === 'Unreadable') {
        unreadable.set(lookup.name, { error: lookup.error, name: lookup.name })
      }
    }

    const zones: ProbeZones = { found: [...found.values()], unreadable: [...unreadable.values()] }

    return zones
  })
}

function reachedLine(permission: Permission, zone: Zone | undefined): string {
  const area =
    zone === undefined ? permissionArea(permission) : `${permissionArea(permission)} in ${zone.domain}`

  // A read answers the same for Read and Edit, so a pass says only that the
  // token reaches the area.
  return needsEdit(permission)
    ? `The token can reach ${area} (doctor cannot tell Read from Edit; deploy needs Edit)`
    : `The token can reach ${area}`
}

function probe(permission: Permission, zone: Zone | undefined) {
  return Effect.gen(function* () {
    const probed = yield* (yield* Cloudflare)
      .probePermission(permission.area, zone)
      .pipe(Effect.result)

    if (probed._tag === 'Success') {
      return pass(reachedLine(permission, zone))
    }

    if (probed.failure.kind !== 'forbidden') {
      return couldNotCheck(
        zone === undefined ? permission.name : `${permission.name} in ${zone.domain}`,
        probed.failure
      )
    }

    if (permission.isOptional) {
      return warn(
        `${permission.name} is missing. Bounces will not be shown. Edit the token under My Profile > API Tokens and add it.`
      )
    }

    return zone === undefined
      ? tokenFail(
          `${permission.name} is missing. Edit the token under My Profile > API Tokens and add it.`
        )
      : tokenFail(
          `${permission.name} is missing for ${zone.domain}. Edit the token under My Profile > API Tokens: add the permission, and include ${zone.domain} under Zone Resources.`
        )
  })
}

// Account permissions once; zone permissions in every zone of the config.
function permissionChecks(zones: ProbeZones) {
  return Effect.gen(function* () {
    const checks: Check[] = []

    for (const permission of permissions) {
      if (permission.scope === 'account') {
        checks.push(yield* probe(permission, undefined))

        continue
      }

      if (zones.found.length === 0 && zones.unreadable.length === 0) {
        checks.push(
          skip(
            `${permission.name} was not checked: no domain in mail.config.ts is a zone in this account yet.`
          )
        )

        continue
      }

      for (const zone of zones.found) {
        checks.push(yield* probe(permission, zone))
      }

      for (const { error, name } of zones.unreadable) {
        checks.push(
          unknown(
            `Could not check ${permission.name}: the zone of ${name} could not be looked up. ${printable(error.message)}`
          )
        )
      }
    }

    return checks
  })
}

export const planUnknownMessage =
  'Could not tell whether this account is on Workers Paid. Courier Crow needs it. Check under Workers & Pages > Plans.'

// Passes on Workers Paid. Cloudflare documents no marker of Workers Free, so
// every other answer is unknown, never a failure.
function planCheck() {
  return Effect.gen(function* () {
    const plan = yield* (yield* Cloudflare).accountPlan().pipe(Effect.result)

    if (plan._tag === 'Success') {
      return plan.success === 'paid'
        ? pass('The account is on Workers Paid')
        : unknown(planUnknownMessage)
    }

    return unknown(
      plan.failure.kind === 'forbidden'
        ? `${planUnknownMessage} Reading the plan needs Account > Billing > Read, which the token does not need otherwise.`
        : `${planUnknownMessage} Reading the plan failed: ${printable(plan.failure.message)}`
    )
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
              `Cloudflare Zero Trust is not set up for this account. Open ${zeroTrustLink}, choose a team name (the free plan is enough), then run bunx couriercrow doctor again.`
            )
          : couldNotCheck('Zero Trust', team.failure)
      ]
    }

    const providers = yield* cloudflare.identityProviderTypes().pipe(Effect.result)

    return [pass(`Zero Trust is set up (${printable(team.success)})`), signInCheck(providers)]
  })
}

const addOneTimePin = 'Zero Trust > Integrations > Identity providers > Add new > One-time PIN'

// Cloudflare's docs: a new organization signs in members of the Cloudflare
// account through the Cloudflare identity provider, and nobody else. They do
// not say whether the list of identity providers shows it, so an empty list
// is unknown, not a failure. Everyone else needs One-time PIN.
function signInCheck(providers: Result.Result<readonly string[], CloudflareError>): Check {
  if (Result.isFailure(providers)) {
    return couldNotCheck('the sign-in methods of Zero Trust', providers.failure)
  }

  if (providers.success.includes('onetimepin')) {
    return pass('Zero Trust has One-time PIN, so people outside your Cloudflare account can sign in')
  }

  return providers.success.length === 0
    ? unknown(
        `Zero Trust lists no sign-in method. A new organization signs in members of your Cloudflare account through Cloudflare, which may not be listed. For anyone else, add One-time PIN under ${addOneTimePin}.`
      )
    : warn(
        `Zero Trust has no One-time PIN. Only people its other sign-in methods know can sign in. For anyone else, add it under ${addOneTimePin}.`
      )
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
            `${domain} is not a zone in this Cloudflare account. Add it to Cloudflare and point its nameservers there, then run bunx couriercrow doctor again.`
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
    const lookup = yield* zoneOfHostname(hostname)

    switch (lookup._tag) {
      case 'Found':
        return pass(`${hostname} is under ${lookup.zone.domain}, a zone in this account`)
      case 'Unreadable':
        return couldNotCheck(hostname, lookup.error)
      case 'None':
        return fail(
          `${hostname} is not under a domain in this Cloudflare account. Add ${hostname.split('.').slice(-2).join('.')} to Cloudflare first, or change app.hostname.`
        )
    }
  })
}

function appChecks(config: MailConfig, appVersion: string | undefined) {
  return Effect.gen(function* () {
    const api = yield* MailboxApi
    const hostname = config.app.hostname
    const checks: Check[] = []
    const running = yield* api.version().pipe(Effect.result)

    if (running._tag === 'Failure') {
      checks.push(
        unknown(`Could not read the version of the app at ${hostname}: ${running.failure.message}`)
      )
    } else if (Option.isNone(running.success)) {
      checks.push(skip('The app is not deployed yet. bunx couriercrow deploy deploys it.'))
    } else if (appVersion !== undefined && running.success.value === appVersion) {
      checks.push(pass(`The app at ${hostname} runs this version (${appVersion})`))
    } else if (appVersion !== undefined) {
      checks.push(
        warn(
          `The app at ${hostname} runs ${printable(running.success.value)}; this command line has ${appVersion}. bunx couriercrow deploy updates it.`
        )
      )
    }

    const hasSeries = Object.values(config.apps ?? {}).some((app) => app.series !== undefined)

    if (hasSeries && running._tag === 'Success' && Option.isSome(running.success)) {
      const key = yield* api.hasSeriesProviderKey().pipe(Effect.result)

      if (key._tag === 'Failure') {
        checks.push(unknown(`Could not check RESEND_API_KEY: ${key.failure.message}`))
      } else if (Option.isSome(key.success) && key.success.value) {
        checks.push(pass('RESEND_API_KEY is set'))
      } else {
        checks.push(
          warn('Series will not send until you run bunx couriercrow set-secret RESEND_API_KEY.')
        )
      }
    } else if (hasSeries) {
      checks.push(
        skip(
          'RESEND_API_KEY was not checked: after the first deploy, run bunx couriercrow set-secret RESEND_API_KEY.'
        )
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

    // A token check that failed on the way says nothing about the token: the
    // other checks still run and tell for themselves.
    if (token._tag === 'Success' && !token.success) {
      return [
        tokenFail(
          'Cloudflare rejected the API token. Create a new one with the steps below and put it in CLOUDFLARE_API_TOKEN.'
        ),
        skip('The other Cloudflare checks need a token Cloudflare accepts.')
      ]
    }

    const checks: Check[] = [
      token._tag === 'Failure'
        ? couldNotCheck('the API token', token.failure)
        : pass('Cloudflare accepts the API token')
    ]

    checks.push(...(yield* permissionChecks(yield* zonesOf(config))))
    checks.push(yield* planCheck())
    checks.push(...(yield* zeroTrustChecks()))

    if (config !== undefined) {
      checks.push(...(yield* domainChecks(config)))
      checks.push(yield* hostnameCheck(config.app.hostname))

      if (!options.forDeploy) {
        checks.push(
          ...(options.hasCredentials
            ? yield* appChecks(config, options.appVersion)
            : [unknown(noCredentialsMessage)])
        )
      }
    }

    return checks
  })
}
