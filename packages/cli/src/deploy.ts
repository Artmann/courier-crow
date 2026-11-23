import { desiredState } from '@mailbox/core'
import type { Change, DomainName, MailConfig } from '@mailbox/core'
import { Effect, Option } from 'effect'

import { writeBuildConfig } from './build-config'
import { Cloudflare, CloudflareError } from './cloudflare/cloudflare-client'
import type { Zone } from './cloudflare/cloudflare-client'
import { notAZoneMessage } from './cloudflare/cloudflare-state'
import { DeployBlocked } from './cloudflare/cloudflare-state'
import type { CloudflareChange } from './cloudflare/cloudflare-state'
import { paidPlanMessage } from './cloudflare/cloudflare-live'
import {
  credentialsMissingMessage,
  DeployFailed,
  prepareApp,
  setPeoplePolicy
} from './cloudflare/first-run'
import { MailboxApi, MailboxApiError } from './mailbox-api'
import { buildPlan, missingPermissionMessage } from './plan'
import type { DeployPlan } from './plan'
import { renderPlan } from './render'
import { Terminal } from './terminal'
import { Wrangler, WranglerError } from './wrangler'
import packageJson from '../package.json'

// The API takes at most this many changes in one post.
export const mailBatchSize = 500

export const needsYesMessage =
  'Run deploy with --yes to apply changes without a prompt.'

export const nothingChangedMessage = 'Nothing was changed.'

export interface DeployOptions {
  // How long to wait for a freshly deployed app to answer.
  appWait?: { everyMilliseconds: number; upToMilliseconds: number }
  // Where the app's files (the bundle) are.
  bundleDirectory: string
  // The folder of the config file. .mailbox/ is created in it.
  directory: string
  takeOver: boolean
  // Skips the question before anything is applied.
  yes: boolean
}

export interface DeployResult {
  // False when nothing was applied: no changes, or the person said no.
  applied: boolean
  plan: DeployPlan
  // Things that did not work but do not stop the deploy.
  warnings: readonly string[]
}

export type DeployError =
  | CloudflareError
  | DeployBlocked
  | DeployFailed
  | MailboxApiError
  | WranglerError

const defaultAppWait = { everyMilliseconds: 5000, upToMilliseconds: 120_000 }

function isEmpty(plan: DeployPlan): boolean {
  return (
    plan.app === 'unchanged' &&
    plan.cloudflare.length === 0 &&
    plan.mail.length === 0
  )
}

function batches(changes: readonly Change[]): Change[][] {
  const result: Change[][] = []

  for (let start = 0; start < changes.length; start += mailBatchSize) {
    result.push(changes.slice(start, start + mailBatchSize))
  }

  return result
}

function removeMxFailed(domain: DomainName): string {
  return `The Cloudflare API token cannot remove the old MX records of ${domain}. Add the permission Zone > DNS > Edit to the token and run deploy again.`
}

// Waits until the deployed app answers with this version of the CLI.
function waitForApp(
  hostname: string,
  wait: { everyMilliseconds: number; upToMilliseconds: number }
) {
  return Effect.gen(function* () {
    const api = yield* MailboxApi
    const attempts = Math.max(
      1,
      Math.ceil(wait.upToMilliseconds / wait.everyMilliseconds)
    )

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      // A failure is the same as no answer yet: a new hostname and a new
      // Access token take a moment to work.
      const version = yield* api
        .version()
        .pipe(Effect.catch(() => Effect.succeed(Option.none<string>())))

      if (Option.isSome(version) && version.value === packageJson.version) {
        return
      }

      if (attempt < attempts) {
        yield* Effect.sleep(`${wait.everyMilliseconds} millis`)
      }
    }

    return yield* new MailboxApiError({
      message: `The mailbox app was deployed but is not answering at ${hostname} yet. DNS for a new hostname can take a few minutes. Run deploy again.`
    })
  })
}

// Builds the plan, shows it, and applies it. Every step is safe to run again
// after a failure: steps that are done are found and skipped.
export function deploy(
  config: MailConfig,
  options: DeployOptions
): Effect.Effect<
  DeployResult,
  DeployError,
  Cloudflare | MailboxApi | Terminal | Wrangler
> {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    const api = yield* MailboxApi
    const terminal = yield* Terminal
    const wrangler = yield* Wrangler
    const hostname = config.app.hostname
    const warnings: string[] = []

    const plan = yield* buildPlan(config, { takeOver: options.takeOver })

    yield* terminal.print(renderPlan(plan, config))

    if (isEmpty(plan)) {
      return { applied: false, plan, warnings }
    }

    if (!options.yes) {
      if (!terminal.stdoutIsTerminal) {
        return yield* new DeployBlocked({ message: needsYesMessage })
      }

      const answer = yield* terminal.ask('Apply these changes? (yes/no)')

      if (answer.trim() !== 'yes') {
        yield* terminal.print(nothingChangedMessage)

        return { applied: false, plan, warnings }
      }
    }

    // The app: database, bucket, Access, then the Worker itself.
    let accessPolicyApplied = false

    if (plan.app === 'deploy') {
      yield* terminal.print('Setting up the database, bucket and Access.')

      const setup = yield* prepareApp(config, options.directory)

      accessPolicyApplied = setup.accessPolicyApplied

      if (setup.credentialsReplaced) {
        yield* terminal.print(credentialsMissingMessage)
      }

      const configPath = yield* writeBuildConfig(
        options.directory,
        options.bundleDirectory,
        {
          accessAudience: setup.accessAudience,
          accessTeamDomain: setup.accessTeamDomain,
          databaseId: setup.databaseId,
          deployClientId: setup.deployClientId,
          hostname
        }
      )

      yield* terminal.print('Applying database migrations.')
      yield* wrangler.applyMigrations(configPath)
      yield* terminal.print(`Deploying the mailbox app to ${hostname}.`)
      yield* wrangler.deploy(configPath)
    }

    // Email Routing, sending and Access, in plan order.
    const zones = new Map<string, Zone>()

    const zoneOf = (domain: DomainName) =>
      Effect.gen(function* () {
        const known = zones.get(domain)

        if (known !== undefined) {
          return known
        }

        const setup = yield* cloudflare.domainSetup(domain).pipe(
          Effect.mapError((error) =>
            error.kind === 'forbidden'
              ? new CloudflareError({
                  kind: 'forbidden',
                  message: missingPermissionMessage(domain)
                })
              : error
          )
        )

        if (setup.zoneId === null) {
          return yield* new DeployBlocked({ message: notAZoneMessage(domain) })
        }

        const zone = { domain, id: setup.zoneId }

        zones.set(domain, zone)

        return zone
      })

    // A forbidden answer on a zone call names the missing permission.
    const inZone = <Value>(
      domain: DomainName,
      effect: Effect.Effect<Value, CloudflareError>,
      message: string = missingPermissionMessage(domain)
    ) =>
      effect.pipe(
        Effect.mapError((error) =>
          error.kind === 'forbidden'
            ? new CloudflareError({ kind: 'forbidden', message })
            : error
        )
      )

    const applyCloudflareChange = (change: CloudflareChange) =>
      Effect.gen(function* () {
        switch (change._tag) {
          case 'ReplaceMxRecords': {
            const zone = yield* zoneOf(change.domain)
            const records = yield* inZone(
              change.domain,
              cloudflare.foreignMxRecords(zone)
            )

            for (const record of records) {
              yield* inZone(
                change.domain,
                cloudflare.deleteDnsRecord(zone, record.id),
                removeMxFailed(change.domain)
              )
            }

            return
          }

          case 'RemoveRoutingRules': {
            const zone = yield* zoneOf(change.domain)
            const rules = yield* inZone(
              change.domain,
              cloudflare.routingRules(zone)
            )

            for (const rule of rules) {
              yield* inZone(
                change.domain,
                cloudflare.deleteRoutingRule(zone, rule.id)
              )
            }

            return
          }

          case 'EnableRouting':
            return yield* inZone(
              change.domain,
              cloudflare.enableRouting(yield* zoneOf(change.domain))
            )

          case 'OnboardSending': {
            const zone = yield* zoneOf(change.domain)

            // Without the Workers Paid plan receiving still works, so the
            // deploy goes on and tells the person at the end.
            const outcome = yield* inZone(
              change.domain,
              cloudflare.onboardSending(zone)
            ).pipe(
              Effect.as('onboarded' as const),
              Effect.catchIf(
                (error) => error.kind === 'paidPlanRequired',
                () => Effect.succeed('needsPaidPlan' as const)
              )
            )

            if (outcome === 'needsPaidPlan') {
              warnings.push(paidPlanMessage)
            } else {
              yield* terminal.print(
                `Sending for ${change.domain} is set up. DNS changes can take 5 to 15 minutes before sending works.`
              )
            }

            return
          }

          case 'SetCatchAll':
            return yield* inZone(
              change.domain,
              cloudflare.setCatchAll(yield* zoneOf(change.domain))
            )

          case 'RemoveCatchAll':
            return yield* inZone(
              change.domain,
              cloudflare.disableCatchAll(yield* zoneOf(change.domain))
            )

          case 'UpdateAccessPolicy': {
            // First-run setup has put the people policy in place already.
            if (accessPolicyApplied) {
              return
            }

            const application = yield* cloudflare.findAccessApplication(hostname)

            if (Option.isNone(application)) {
              return yield* new DeployFailed({
                message: `The Access application for ${hostname} was not found. Delete .mailbox/credentials.json and run deploy again to create it.`
              })
            }

            return yield* setPeoplePolicy(
              application.value.id,
              desiredState(config).people.map((person) => person.email)
            )
          }
        }
      })

    if (plan.cloudflare.length > 0) {
      yield* terminal.print('Applying the Cloudflare changes.')
    }

    for (const change of plan.cloudflare) {
      yield* applyCloudflareChange(change)
    }

    // Mail changes, in batches. The API applies each change idempotently.
    if (plan.mail.length > 0) {
      if (plan.app === 'deploy') {
        yield* waitForApp(hostname, options.appWait ?? defaultAppWait)
      }

      const parts = batches(plan.mail)

      for (const [index, part] of parts.entries()) {
        yield* api.applyChanges(part).pipe(
          Effect.mapError(
            (error) =>
              new MailboxApiError({
                message: `The mail changes could not be applied (batch ${index + 1} of ${parts.length}). ${error.message} Run deploy again. Steps already applied are skipped.`
              })
          )
        )
      }
    }

    yield* terminal.print('Deploy finished.')

    return { applied: true, plan, warnings }
  })
}
