import { desiredState, maxChangesPerRequest } from '@couriercrow/core'
import type { Change, DomainName, MailConfig } from '@couriercrow/core'
import { Effect, Option } from 'effect'

import { appNeedsTerminalMessage, applyAppCredentials, printCredentials } from './app-credentials'
import type { AppCredentials } from './app-credentials'
import { appVersionFor, checkBundle, readAppVersion, writeBuildConfig } from './build-config'
import {
  Cloudflare,
  CloudflareError,
  coversExactly,
  describeCoverage,
  unsubscribeDomain,
  unsubscribePolicyName
} from './cloudflare/cloudflare-client'
import type { Zone } from './cloudflare/cloudflare-client'
import { paidPlanMessage } from './cloudflare/cloudflare-live'
import {
  DeployBlocked,
  notAZoneMessage
} from './cloudflare/cloudflare-state'
import type { CloudflareChange } from './cloudflare/cloudflare-state'
import {
  ciCredentialsMessage,
  credentialsMismatchMessage,
  credentialsMissingMessage,
  DeployFailed,
  ensureIgnored,
  prepareApp,
  setPeoplePolicy
} from './cloudflare/first-run'
import { accountChecks, failedLines, formatCheck, hasFailed } from './doctor'
import { MailboxApi, MailboxApiError } from './mailbox-api'
import {
  buildPlan,
  missingPermissionMessage,
  purgingInConfigMessage,
  queueReadByOtherMessage,
  queuesNotPermittedMessage,
  queuesNotReadMessage
} from './plan'
import type { DeployPlan } from './plan'
import { accountPermissions } from './permissions'
import { printable } from './printable'
import { credentialsPath, resourceName } from './product'
import { renderPlan } from './render'
import { Terminal } from './terminal'
import { Wrangler, WranglerError } from './wrangler'

// The API takes at most this many changes in one post, so a post stays within
// D1's queries per Worker invocation.
export const mailBatchSize = maxChangesPerRequest

export { ciCredentialsMessage }

export const needsYesMessage =
  'Run deploy with --yes to apply changes without a prompt.'

export const nothingChangedMessage = 'Nothing was changed.'

export const skippedChecksMessage = 'Skipped the checks. Run bunx couriercrow doctor to see them.'

export function seriesKeyMissingMessage(app: string): string {
  return `Series for ${app} will not send until you run bunx couriercrow set-secret RESEND_API_KEY.`
}

export const unsubscribeApplicationRemovedMessage =
  'The unsubscribe page application was removed in Cloudflare while deploying. Run deploy again.'

export const unsubscribeBypassRemovedMessage =
  'The unsubscribe page application covered more than /u/. Its open-to-everyone rule was removed. Run deploy again to recreate it.'

export const credentialsRecreatedMessage =
  'Deploy credentials were recreated, so the plan was computed again:'

export interface DeployOptions {
  // The Cloudflare account, for links into the dashboard.
  accountId: string
  // How long to wait for a freshly deployed app to answer.
  appWait?: { everyMilliseconds: number; upToMilliseconds: number }
  // Where the app's files (the bundle) are.
  bundleDirectory: string
  // The folder of the config file. .courier-crow/ is created in it.
  directory: string
  // The variables of the run. COURIER_CROW_DEPLOY_CLIENT_ID and _SECRET win
  // over the credentials file. None when not given.
  environment?: Readonly<Record<string, string | undefined>>
  // Leaves out the checks of crow doctor that run first.
  skipChecks?: boolean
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
    plan.appsWithoutCredentials.length === 0 &&
    (plan.appsMovedHostname ?? []).length === 0 &&
    (plan.unusedAppTokens ?? []).length === 0 &&
    plan.cloudflare.length === 0 &&
    plan.mail.length === 0 &&
    plan.movesFrom === undefined
  )
}

// Whether apps get or lose service tokens in this plan.
function changesAppTokens(plan: DeployPlan): boolean {
  return (
    plan.appsWithoutCredentials.length > 0 ||
    (plan.appsMovedHostname ?? []).length > 0 ||
    (plan.unusedAppTokens ?? []).length > 0 ||
    plan.movesFrom !== undefined ||
    plan.mail.some(
      (change) => change._tag === 'AddApp' || change._tag === 'RemoveApp'
    )
  )
}

function batches(changes: readonly Change[]): Change[][] {
  const result: Change[][] = []

  for (let start = 0; start < changes.length; start += mailBatchSize) {
    result.push(changes.slice(start, start + mailBatchSize))
  }

  return result
}

// A mailbox in the config that is being purged can neither be restored nor
// finished by a deploy. Nothing is changed until the person decides.
function blockPurgingInConfig(plan: DeployPlan, config: MailConfig) {
  const wanted = new Set<string>(
    desiredState(config).mailboxes.map((mailbox) => mailbox.address)
  )
  const blocked = (plan.purgingMailboxes ?? []).find((address) =>
    wanted.has(address)
  )

  return blocked === undefined
    ? Effect.void
    : Effect.fail(new DeployBlocked({ message: purgingInConfigMessage(blocked) }))
}

// Changes that take mail access away.
function isRevocation(change: Change): boolean {
  return change._tag === 'RemovePerson' || change._tag === 'RevokeAccess'
}

function removeMxFailed(domain: DomainName): string {
  return `The Cloudflare API token cannot remove the old MX records of ${domain}. Add the permission Zone > DNS > Edit to the token and run deploy again.`
}

function changedWhileConfirming(domain: DomainName): string {
  return `${domain} changed while you were confirming: new MX records or routing rules appeared. Run deploy --take-over again to see and confirm them.`
}

// `reason` is the text of Cloudflare's error, when the cause is not a missing
// permission.
function sessionsNotEnded(email: string, reason: string | undefined): string {
  const needs =
    reason === undefined
      ? ` (the API token needs ${accountPermissions.zeroTrust})`
      : `: ${printable(reason)}`

  return `Could not end ${printable(email)}'s open sessions${needs}. They lose access to mail now, but stay signed in to the app until their session expires.`
}

function sendingNotSetUp(domain: DomainName, accountId: string): string {
  return `Sending is not set up for ${domain} yet. Receiving works. Finish the step at https://dash.cloudflare.com/${accountId}/${domain}/email/sending, then run deploy again.`
}

const queueNotCreatedMessage =
  'The queue for delivery problems could not be created. Mail works, but bounces will not be shown. Run deploy again to retry.'

const queueNotConnectedMessage =
  'The Courier Crow app could not be connected to the queue for delivery problems. Mail works, but bounces will not be shown. Run deploy again to retry.'

function notSubscribed(domain: DomainName): string {
  return `Delivery problems will not be shown for ${domain}: Cloudflare did not accept the subscription. Mail works. Run deploy again to retry.`
}

function stillSubscribed(domain: string): string {
  return `Cloudflare still reports delivery problems for ${printable(domain)}. Run deploy again to remove the subscription.`
}

// Waits until the deployed app answers with the build id of the bundle, at
// most until the deadline, however long single answers take.
function waitForApp(
  hostname: string,
  appVersion: string,
  wait: { everyMilliseconds: number; upToMilliseconds: number }
) {
  return Effect.gen(function* () {
    const api = yield* MailboxApi

    const poll = Effect.gen(function* () {
      for (;;) {
        // A failure is the same as no answer yet: a new hostname and a new
        // Access token take a moment to work.
        const version = yield* api
          .version()
          .pipe(Effect.catch(() => Effect.succeed(Option.none<string>())))

        if (Option.isSome(version) && version.value === appVersion) {
          return
        }

        yield* Effect.sleep(`${wait.everyMilliseconds} millis`)
      }
    })

    yield* poll.pipe(
      Effect.timeoutOrElse({
        duration: `${wait.upToMilliseconds} millis`,
        orElse: () =>
          Effect.fail(
            new MailboxApiError({
              message: `The Courier Crow app was deployed but is not answering at ${hostname} yet. DNS for a new hostname can take a few minutes. Run deploy again.`
            })
          )
      })
    )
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
    const appWait = options.appWait ?? defaultAppWait
    const warnings: string[] = []
    // A run without a terminal (CI) creates no secret it would have to
    // print or keep.
    const interactive = terminal.stdinIsTerminal && terminal.stdoutIsTerminal

    // A warning is printed when it happens, so a later failure cannot lose
    // it. The result carries them too.
    const warn = (text: string) =>
      Effect.gen(function* () {
        warnings.push(text)
        yield* terminal.warn(text)
      })

    // The checks of crow doctor first: when one fails, nothing is changed and
    // deploy stops with the same lines. A check that could not tell is a
    // warning. --skip-checks leaves them all out.
    if (options.skipChecks === true) {
      yield* warn(skippedChecksMessage)
    } else {
      const checks = yield* accountChecks(config, { forDeploy: true })

      if (hasFailed(checks)) {
        return yield* new DeployBlocked({ message: failedLines(checks).join('\n') })
      }

      for (const check of checks.filter((candidate) => candidate.mark === 'unknown')) {
        yield* warn(formatCheck(check))
      }
    }

    // The question needs a person: stdin and stdout are terminals.
    const confirmed = Effect.gen(function* () {
      if (options.yes) {
        return true
      }

      if (!terminal.stdoutIsTerminal || !terminal.stdinIsTerminal) {
        return yield* new DeployBlocked({ message: needsYesMessage })
      }

      const answer = yield* terminal.ask('Apply these changes? (yes/no)')

      return answer.trim().toLowerCase() === 'yes'
    })

    // Series need RESEND_API_KEY in the Worker. Deploy cannot set it, so it
    // says so for every app that has series while the key is missing.
    const warnAboutSeriesKey = Effect.gen(function* () {
      const withSeries = desiredState(config)
        .apps.filter((app) => app.series !== null)
        .map((app) => app.name)

      if (withSeries.length === 0) {
        return
      }

      const hasKey = yield* api
        .hasSeriesProviderKey()
        .pipe(Effect.catch(() => Effect.succeed(Option.none<boolean>())))

      if (Option.isSome(hasKey) && !hasKey.value) {
        for (const name of withSeries) {
          yield* warn(seriesKeyMissingMessage(name))
        }
      }
    })

    const appVersion = appVersionFor(
      yield* readAppVersion(options.bundleDirectory, 'deploy'),
      config.app
    )
    const planOptions = { appVersion, takeOver: options.takeOver }
    const first = yield* buildPlan(config, planOptions)

    yield* terminal.print(renderPlan(first, config))
    yield* blockPurgingInConfig(first, config)

    if (isEmpty(first)) {
      yield* warnAboutSeriesKey

      return { applied: false, plan: first, warnings }
    }

    if (!(yield* confirmed)) {
      yield* terminal.print(nothingChangedMessage)

      return { applied: false, plan: first, warnings }
    }

    let plan = first
    let accessPolicyApplied = false
    let appAnswered = false
    let revocationsPosted = false

    const emails = desiredState(config).people.map((person) => person.email)

    // Posts a list of changes in batches. A failed batch is retried by running
    // deploy again: the API applies every change idempotently.
    const postMail = (changes: readonly Change[]) =>
      Effect.gen(function* () {
        const parts = batches(changes)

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
      })

    // People who lose access stop reading mail before anything else changes.
    // Their open Access sessions end too, as far as the token allows it.
    // Used for the first plan and for a plan that was computed again.
    const revokeRemovedPeople = Effect.gen(function* () {
      revocationsPosted = false

      const removed = plan.mail.flatMap((change) =>
        change._tag === 'RemovePerson' ? [change.email] : []
      )
      const revocations = plan.mail.filter(isRevocation)

      for (const email of removed) {
        yield* cloudflare.revokeAccessSessions(email).pipe(
          Effect.catch((error) =>
            warn(
              sessionsNotEnded(
                email,
                error.kind === 'forbidden' ? undefined : error.message
              )
            )
          )
        )
      }

      if (revocations.length === 0) {
        return
      }

      // Only an app that is deployed and accepts the credentials has people
      // to revoke.
      const version = yield* api
        .version()
        .pipe(Effect.catch(() => Effect.succeed(Option.none<string>())))

      if (Option.isSome(version)) {
        yield* postMail(revocations)

        revocationsPosted = true
      }
    })

    // The Access policy: exactly the people of the config.
    const updateAccessPolicy = Effect.gen(function* () {
      const application = yield* cloudflare.findAccessApplication(hostname)

      if (Option.isNone(application)) {
        return yield* new DeployFailed({
          message: `The Access application for ${hostname} was not found. Delete ${credentialsPath} and run deploy again to create it.`
        })
      }

      yield* setPeoplePolicy(application.value.id, emails)

      accessPolicyApplied = true
    })

    // The app: database, bucket, Access, then the Worker itself.
    if (plan.app === 'deploy') {
      yield* checkBundle(options.bundleDirectory, 'deploy')
      yield* ensureIgnored(options.directory)
      yield* terminal.print('Setting up the database, bucket and Access.')

      const setup = yield* prepareApp(config, options.directory, {
        canCreateCredentials: interactive,
        environment: options.environment ?? {}
      })

      accessPolicyApplied = setup.accessPolicyApplied

      if (setup.credentialsReplaced === 'missing') {
        yield* terminal.print(credentialsMissingMessage)
      } else if (setup.credentialsReplaced === 'mismatch') {
        yield* terminal.print(credentialsMismatchMessage)
      }

      yield* revokeRemovedPeople

      const configPath = yield* writeBuildConfig(
        options.directory,
        options.bundleDirectory,
        {
          accessAudience: setup.accessAudience,
          accessTeamDomain: setup.accessTeamDomain,
          appVersion,
          authenticationHost: config.app.authenticationHost,
          branding: config.app.branding,
          databaseId: setup.databaseId,
          deployClientId: setup.deployClientId,
          hostname
        }
      )

      yield* terminal.print('Applying database migrations.')
      yield* wrangler.applyMigrations(configPath)
      yield* terminal.print(`Deploying the Courier Crow app to ${hostname}.`)
      yield* wrangler.deploy(configPath)

      // The plan was computed against an app that did not accept the old
      // credentials, so it saw an empty state. Look again with the new ones.
      if (setup.credentialsReplaced !== undefined) {
        yield* waitForApp(hostname, appVersion, appWait)

        appAnswered = true
        plan = yield* buildPlan(config, planOptions)

        yield* terminal.print(credentialsRecreatedMessage)
        yield* terminal.print(renderPlan(plan, config))
        yield* blockPurgingInConfig(plan, config)

        if (!(yield* confirmed)) {
          yield* terminal.print(
            'Stopped. The app was deployed, but nothing else was changed. Run deploy again to continue.'
          )

          return { applied: false, plan, warnings }
        }

        // The same removal steps as for a first plan, before anything else
        // of this plan changes.
        yield* revokeRemovedPeople
      }
    } else {
      // The app is there: access changes first.
      if (plan.cloudflare.some((change) => change._tag === 'UpdateAccessPolicy')) {
        yield* updateAccessPolicy
      }

      yield* revokeRemovedPeople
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

    // Something that is gone already does not need deleting.
    const skipGone = (effect: Effect.Effect<void, CloudflareError>) =>
      effect.pipe(
        Effect.catchIf(
          (error) => error.kind === 'notFound',
          () => Effect.void
        )
      )

    // Finds or creates the queue for delivery problems and connects the Worker
    // to it. Undefined, after a warning, when that did not work.
    const connectDeliveryQueue = Effect.gen(function* () {
      const queue = yield* cloudflare.findQueue(resourceName).pipe(
        Effect.flatMap((found) =>
          Option.isSome(found)
            ? Effect.succeed(found.value)
            : cloudflare
                .createQueue(resourceName)
                .pipe(Effect.map((id) => ({ id, reader: 'none' as const })))
        ),
        Effect.catch((error) =>
          warn(
            error.kind === 'forbidden' ? queuesNotPermittedMessage : queueNotCreatedMessage
          ).pipe(Effect.as(undefined))
        )
      )

      if (queue === undefined || queue.reader === 'ours') {
        return queue?.id
      }

      if (queue.reader === 'other') {
        yield* warn(queueReadByOtherMessage)

        return undefined
      }

      return yield* cloudflare.connectDeliveryQueue(queue.id).pipe(
        Effect.as(queue.id),
        Effect.catch((error) =>
          warn(
            error.kind === 'forbidden' ? queuesNotPermittedMessage : queueNotConnectedMessage
          ).pipe(Effect.as(undefined))
        )
      )
    })

    // The queue the Worker reads already, for a plan with subscriptions only.
    const findDeliveryQueue = cloudflare.findQueue(resourceName).pipe(
      Effect.map((found) =>
        Option.isSome(found) && found.value.reader === 'ours' ? found.value.id : undefined
      ),
      Effect.catch(() => Effect.succeed(undefined)),
      Effect.tap((id) => (id === undefined ? warn(queuesNotReadMessage) : Effect.void))
    )

    const applyCloudflareChanges = Effect.gen(function* () {
      // The queue for delivery problems, once it was looked up. Its id is
      // undefined when it cannot be used.
      let deliveryQueue: { id: string | undefined } | undefined = undefined
      const withoutSending = new Set<string>()
      // Domains where --take-over deleted records. Before such a domain
      // receives mail, nothing foreign may be left.
      const tookOver = new Set<string>(
        plan.cloudflare.flatMap((change) =>
          change._tag === 'ReplaceMxRecords' ||
          change._tag === 'RemoveRoutingRules'
            ? [change.domain]
            : []
        )
      )
      const checked = new Set<string>()

      // Only what the plan showed was deleted. Something that appeared since
      // then is left alone and stops the deploy.
      const ensureNothingNew = (domain: DomainName) =>
        Effect.gen(function* () {
          if (!tookOver.has(domain) || checked.has(domain)) {
            return
          }

          checked.add(domain)

          const zone = yield* zoneOf(domain)
          const mx = yield* inZone(domain, cloudflare.foreignMxRecords(zone))
          const rules = yield* inZone(domain, cloudflare.routingRules(zone))

          if (mx.length > 0 || rules.length > 0) {
            return yield* new DeployBlocked({
              message: changedWhileConfirming(domain)
            })
          }
        })

      const apply = (change: CloudflareChange) =>
        Effect.gen(function* () {
          switch (change._tag) {
            case 'ReplaceMxRecords': {
              const zone = yield* zoneOf(change.domain)

              for (const record of change.records) {
                yield* skipGone(
                  inZone(
                    change.domain,
                    cloudflare.deleteDnsRecord(zone, record.id),
                    removeMxFailed(change.domain)
                  )
                )
              }

              return
            }

            case 'RemoveRoutingRules': {
              const zone = yield* zoneOf(change.domain)

              for (const rule of change.rules) {
                yield* skipGone(
                  inZone(
                    change.domain,
                    cloudflare.deleteRoutingRule(zone, rule.id)
                  )
                )
              }

              return
            }

            case 'EnableRouting':
              yield* ensureNothingNew(change.domain)

              return yield* inZone(
                change.domain,
                cloudflare.enableRouting(yield* zoneOf(change.domain))
              )

            case 'SetCatchAll':
              yield* ensureNothingNew(change.domain)

              return yield* inZone(
                change.domain,
                cloudflare.setCatchAll(yield* zoneOf(change.domain))
              )

            case 'OnboardSending': {
              const zone = yield* zoneOf(change.domain)

              // Receiving works without sending, so whatever goes wrong here
              // is a warning and the deploy goes on.
              const outcome = yield* inZone(
                change.domain,
                cloudflare.onboardSending(zone)
              ).pipe(
                Effect.as('onboarded' as const),
                Effect.catch((error) =>
                  Effect.succeed(
                    error.kind === 'alreadyExists'
                      ? ('exists' as const)
                      : error.kind === 'paidPlanRequired'
                        ? ('needsPaidPlan' as const)
                        : ('failed' as const)
                  )
                )
              )

              if (outcome === 'failed' || outcome === 'needsPaidPlan') {
                withoutSending.add(change.domain)
              }

              if (outcome === 'needsPaidPlan') {
                yield* warn(paidPlanMessage)
              } else if (outcome === 'failed') {
                yield* warn(sendingNotSetUp(change.domain, options.accountId))
              } else if (outcome === 'onboarded') {
                yield* terminal.print(
                  `Sending for ${change.domain} is set up. DNS changes can take 5 to 15 minutes before sending works.`
                )
              }

              return
            }

            case 'RemoveCatchAll':
              return yield* inZone(
                change.domain,
                cloudflare.disableCatchAll(yield* zoneOf(change.domain))
              )

            case 'UpdateAccessApplication':
              return yield* cloudflare.updateAccessApplication(
                change.applicationId
              )

            // The application first, then its bypass policy. A run that
            // stops in between leaves an application that lets nobody in;
            // the next plan sees it and adds the policy.
            case 'OpenUnsubscribePage': {
              const isNew = change.applicationId === null
              const applicationId =
                change.applicationId ??
                (yield* cloudflare.createUnsubscribeApplication(change.hostname)).id
              const coverage = yield* cloudflare.accessApplicationCoverage(applicationId)

              if (Option.isNone(coverage)) {
                return yield* new DeployFailed({ message: unsubscribeApplicationRemovedMessage })
              }

              // The bypass policy opens whatever the application covers, so
              // it goes only on an application for exactly <hostname>/u/*:
              // its domain, and its destinations and self-hosted domains when
              // it has them, hold that path and nothing else.
              if (!coversExactly(coverage.value, unsubscribeDomain(change.hostname))) {
                if (isNew) {
                  yield* skipGone(cloudflare.deleteAccessApplication(applicationId))
                }

                return yield* new DeployFailed({
                  message: `Cloudflare did not create the unsubscribe page as a path-only application (got ${printable(describeCoverage(coverage.value))}). Nothing was opened. This needs a fix in Courier Crow; series can still unsubscribe by mail.`
                })
              }

              return yield* cloudflare
                .createAccessPolicy(applicationId, {
                  decision: 'bypass',
                  include: [{ _tag: 'Everyone' }],
                  name: unsubscribePolicyName
                })
                .pipe(
                  Effect.catchIf(
                    (error) => error.kind === 'notFound',
                    () => Effect.fail(new DeployFailed({ message: unsubscribeApplicationRemovedMessage }))
                  )
                )
            }

            case 'CloseUnsubscribePage':
              return yield* skipGone(
                cloudflare.deleteAccessApplication(change.applicationId)
              )

            // The page is open to more than /u/: the bypass goes at once,
            // and the deploy stops there.
            case 'RemoveUnsubscribeBypass':
              yield* skipGone(
                cloudflare.deleteAccessPolicy(change.applicationId, change.policyId)
              )

              return yield* new DeployFailed({ message: unsubscribeBypassRemovedMessage })

            // Mail works without these three, so whatever goes wrong is a
            // warning.
            case 'ConnectDeliveryQueue':
              deliveryQueue = { id: yield* connectDeliveryQueue }

              return

            case 'SubscribeDelivery': {
              if (withoutSending.has(change.domain)) {
                return
              }

              deliveryQueue ??= { id: yield* findDeliveryQueue }

              const queue = deliveryQueue.id

              if (queue === undefined) {
                return
              }

              return yield* zoneOf(change.domain).pipe(
                Effect.flatMap((zone) => cloudflare.subscribeDelivery(zone, queue)),
                Effect.flatMap(() =>
                  terminal.print(
                    `Delivery problems for ${change.domain} are reported from now on. It can take about 10 minutes before the first ones show.`
                  )
                ),
                Effect.catch(() => warn(notSubscribed(change.domain)))
              )
            }

            case 'UnsubscribeDelivery':
              return yield* skipGone(
                cloudflare.deleteDeliverySubscription(change.subscriptionId)
              ).pipe(Effect.catch(() => warn(stillSubscribed(change.domain))))

            case 'UpdateAccessPolicy':
              // First-run setup, or the step above, did this already.
              if (!accessPolicyApplied) {
                return yield* updateAccessPolicy
              }

              return
          }
        })

      for (const change of plan.cloudflare) {
        yield* apply(change)
      }

      // A domain that needed no routing or catch-all change is checked too.
      for (const domain of tookOver) {
        yield* ensureNothingNew(domain as DomainName)
      }
    })

    if (plan.cloudflare.length > 0) {
      yield* terminal.print('Applying the Cloudflare changes.')
    }

    yield* applyCloudflareChanges

    // The mail changes, in plan order. Revocations went first, if they could.
    const remaining = revocationsPosted
      ? plan.mail.filter((change) => !isRevocation(change))
      : plan.mail

    if (remaining.length > 0) {
      if (first.app === 'deploy' && !appAnswered) {
        yield* waitForApp(hostname, appVersion, appWait)
      }

      yield* postMail(remaining)
    }

    // Apps get their tokens once the API knows them. The secrets are printed
    // last, in a block of their own, so they are not lost in the output.
    let credentials: readonly AppCredentials[] = []

    if (changesAppTokens(plan)) {
      if (remaining.length === 0 && first.app === 'deploy' && !appAnswered) {
        yield* waitForApp(hostname, appVersion, appWait)
      }

      yield* terminal.print('Applying credentials for apps.')

      const applied = yield* applyAppCredentials(hostname, interactive)

      credentials = applied.saved

      for (const app of applied.needTerminal) {
        yield* warn(appNeedsTerminalMessage(app))
      }
    }

    // The app answers at its new hostname and its apps have credentials
    // there: what Courier Crow made for the old hostname goes, exactly what the
    // plan listed. Something gone already is fine.
    if (plan.movesFrom !== undefined) {
      for (const application of plan.movesFrom.applications) {
        yield* skipGone(cloudflare.deleteAccessApplication(application.id))
      }

      for (const token of plan.movesFrom.tokens) {
        yield* skipGone(cloudflare.deleteServiceToken(token.id))
      }
    }

    yield* warnAboutSeriesKey
    yield* terminal.print('Deploy finished.')
    yield* printCredentials(hostname, credentials)

    return { applied: true, plan, warnings }
  })
}
