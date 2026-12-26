import { desiredState, planChanges } from '@couriercrow/core'
import type {
  Change,
  CurrentState,
  DomainName,
  EmailAddress,
  MailConfig
} from '@couriercrow/core'
import { Effect, Option } from 'effect'

import {
  Cloudflare,
  CloudflareError,
  coversExactly,
  describeCoverage,
  unsubscribeDomain,
  unsubscribePolicyName,
  workerName
} from './cloudflare/cloudflare-client'
import { appsMovedHostname, unusedAppTokens } from './app-credentials'
import { authenticationPartOf } from './build-config'
import { accountPermissions, zonePermissions } from './permissions'
import { printable } from './printable'
import {
  appOfAppToken,
  hostnameOfDeployToken,
  productName,
  resourceName
} from './product'
import {
  accessPolicyChange,
  DeployBlocked,
  domainChanges,
  existingSetupMessage,
  hasExistingSetup,
  notAZoneMessage
} from './cloudflare/cloudflare-state'
import type { ServiceTokenSummary } from './cloudflare/cloudflare-client'
import type { CloudflareChange } from './cloudflare/cloudflare-state'
import { MailboxApi, MailboxApiError } from './mailbox-api'

// What deploying the app creates or reuses in the account.
export interface AppResource {
  _tag: 'AccessApplication' | 'Bucket' | 'Database' | 'Worker'
  name: string
  // replace: only for a Worker that is not ours, with --take-over.
  state: 'create' | 'replace' | 'use'
}

export interface DeployPlan {
  app: 'deploy' | 'unchanged'
  // app.authenticationHost differs from the one the running app has (none
  // before the first deploy). to: null when it is no longer set. Absent
  // when it stays.
  authenticationHost?: { to: string | null }
  // Apps with a client id while no app token is named for this hostname:
  // app.hostname changed. Deploy gives them new credentials. Absent when
  // there are none.
  appsMovedHostname?: readonly string[]
  // Apps that are deployed but have no service token: a deploy stopped after
  // adding them. Deploy gives them credentials.
  appsWithoutCredentials: readonly string[]
  cloudflare: readonly CloudflareChange[]
  // Why delivery problems cannot be shown. A note, not a change: a change that
  // can never be made would show in every plan. Absent otherwise.
  deliveryProblemsNote?: string
  // No app has series any more, but mail already sent links to the
  // unsubscribe page until then: it stays open. A note, not a change.
  // Absent otherwise.
  keepUnsubscribePageUntil?: string
  // People the app has now, so a removal can show the name.
  currentPeople: readonly { email: EmailAddress; name: string }[]
  mail: readonly Change[]
  // Apps the plan adds again because their domain changed: they keep their
  // log and credentials, so the plan says "move". Absent when there are none.
  movedApps?: readonly string[]
  // app.hostname changed: deploy removes what Courier Crow made for the old
  // hostnames, found by its names. While the app does not answer at the new
  // one yet, apps get new credentials too. When it answers there already
  // (isFinishing), a move that stopped halfway is finished. Absent
  // otherwise.
  movesFrom?: {
    applications: readonly { hostname: string; id: string }[]
    isFinishing: boolean
    tokens: readonly { id: string; name: string }[]
  }
  // Mailboxes that `crow purge` started deleting and has not finished.
  // Absent when there are none.
  purgingMailboxes?: readonly EmailAddress[]
  // Service tokens named for an app of this deployment that no app uses.
  // Deploy deletes them. Absent when there are none.
  unusedAppTokens?: readonly { app: string; id: string }[]
  // Empty unless the app is deployed.
  resources: readonly AppResource[]
}

export function purgingInConfigMessage(address: EmailAddress): string {
  return `${address} is in mail.config.ts but is being purged. Finish the purge with bunx couriercrow purge ${address}, or remove it from the config.`
}

const emptyState: CurrentState = {
  apps: [],
  domains: [],
  mailboxes: [],
  people: [],
  seriesProvider: null
}

export function missingPermissionMessage(domain: DomainName): string {
  return `The Cloudflare API token is missing a permission for ${domain}. It needs ${[...zonePermissions, accountPermissions.emailSending].join(', ')}. Update the token and run again.`
}

export const foreignWorkerMessage = `A Worker named ${workerName} already exists in this account and is not a ${productName} app. Deploying would replace it. Run deploy with --take-over to replace it, or rename that Worker.`

const accessPermissionMessage = `The Cloudflare API token cannot manage Access applications in this account. Add the permission ${accountPermissions.zeroTrust} to the token and run deploy again.`

export const queuesNotPermittedMessage = `Delivery problems will not be shown: the Cloudflare API token cannot manage queues. Add the permission ${accountPermissions.queues} to the token and run deploy again.`

export const queuesNotReadMessage =
  'Delivery problems could not be checked: Cloudflare did not list the queues. Mail works. Run deploy again to retry.'

export const queueReadByOtherMessage = `Delivery problems will not be shown: another program reads the queue ${resourceName}. Remove its consumer in the Cloudflare dashboard and run deploy again.`

// The queue that Cloudflare writes delivery problems to, and one subscription
// per domain. Never fails: mail works without it, so a problem is a note.
function planDeliveryProblems(
  domains: readonly DomainName[]
): Effect.Effect<{ changes: CloudflareChange[]; note?: string }, never, Cloudflare> {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    const queue = Option.getOrUndefined(yield* cloudflare.findQueue(resourceName))

    if (queue?.reader === 'other') {
      return { changes: [], note: queueReadByOtherMessage }
    }

    const subscriptions =
      queue === undefined ? [] : yield* cloudflare.deliverySubscriptions(queue.id)
    const subscribed = new Set(subscriptions.map((subscription) => subscription.domain))
    const wanted = new Set<string>(domains)
    const changes: CloudflareChange[] = [
      ...(queue?.reader === 'ours' ? [] : [{ _tag: 'ConnectDeliveryQueue' as const }]),
      ...domains
        .filter((domain) => !subscribed.has(domain))
        .map((domain) => ({ _tag: 'SubscribeDelivery' as const, domain })),
      ...subscriptions
        .filter((subscription) => !wanted.has(subscription.domain))
        .map(({ domain, id }) => ({
          _tag: 'UnsubscribeDelivery' as const,
          domain,
          subscriptionId: id
        }))
    ]

    return { changes }
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed({
        changes: [],
        note: error.kind === 'forbidden' ? queuesNotPermittedMessage : queuesNotReadMessage
      })
    )
  )
}

// appVersion: the build id of the bundle (bundle/version.json). The app is
// deployed when the running app answers with anything else.
export function buildPlan(
  config: MailConfig,
  options: { appVersion: string; takeOver: boolean }
): Effect.Effect<
  DeployPlan,
  CloudflareError | DeployBlocked | MailboxApiError,
  Cloudflare | MailboxApi
> {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    const api = yield* MailboxApi

    const version = yield* api.version()
    const state = yield* api.currentState()
    const current = Option.getOrElse(state, () => emptyState)
    const desired = desiredState(config)

    const setupFor = (domain: DomainName) =>
      cloudflare.domainSetup(domain).pipe(
        Effect.mapError((error) =>
          error.kind === 'forbidden'
            ? new CloudflareError({
                kind: 'forbidden',
                message: missingPermissionMessage(domain)
              })
            : error
        )
      )

    const changes: CloudflareChange[] = []

    for (const domain of desired.domains) {
      const setup = yield* setupFor(domain)

      if (setup.zoneId === null) {
        return yield* new DeployBlocked({ message: notAZoneMessage(domain) })
      }

      if (
        !setup.catchAllPointsToWorker &&
        !options.takeOver &&
        hasExistingSetup(setup)
      ) {
        return yield* new DeployBlocked({
          message: existingSetupMessage(setup)
        })
      }

      // With --take-over the plan lists exactly what will be replaced, by id.
      // Deploy deletes only those.
      const foreign =
        options.takeOver && hasExistingSetup(setup)
          ? yield* Effect.gen(function* () {
              const zone = { domain, id: setup.zoneId ?? '' }
              const mxRecords = yield* cloudflare.foreignMxRecords(zone)
              const rules = yield* cloudflare.routingRules(zone)

              return { mxRecords, rules }
            }).pipe(
              Effect.mapError((error) =>
                error.kind === 'forbidden'
                  ? new CloudflareError({
                      kind: 'forbidden',
                      message: missingPermissionMessage(domain)
                    })
                  : error
              )
            )
          : undefined

      changes.push(...domainChanges(setup, foreign))
    }

    // Domains that left the config stop receiving mail.
    const wanted = new Set<string>(desired.domains)

    for (const domain of current.domains.filter((name) => !wanted.has(name))) {
      const setup = yield* setupFor(domain)

      if (setup.catchAllPointsToWorker) {
        changes.push({ _tag: 'RemoveCatchAll', domain })
      }
    }

    const withAccessMessage = Effect.mapError((error: CloudflareError) =>
      error.kind === 'forbidden'
        ? new CloudflareError({
            kind: 'forbidden',
            message: accessPermissionMessage
          })
        : error
    )

    // What Courier Crow made for hostnames other than this one, found by
    // its names only (see product.ts): deploy tokens, app tokens and Access
    // applications named Courier Crow. While the app moves (it does not
    // answer here yet), the old hostnames are those of the deploy tokens.
    // Once it answers here (isFinishing), any of the three names one. None:
    // undefined.
    const leftAtOldHostnames = (
      hostname: string,
      tokens: readonly ServiceTokenSummary[],
      isFinishing: boolean
    ) =>
      Effect.gen(function* () {
        const deployFor = hostnameOfDeployToken
        const appFor = (name: string) => appOfAppToken(name)?.hostname
        const others = (names: readonly (string | undefined)[]) =>
          names.flatMap((found) => (found === undefined || found === hostname ? [] : [found]))
        const deployHostnames = others(tokens.map((token) => deployFor(token.name)))

        if (!isFinishing && deployHostnames.length === 0) {
          return undefined
        }

        const mailboxApplications = yield* cloudflare
          .mailboxApplications()
          .pipe(withAccessMessage)
        const oldHostnames = new Set([
          ...deployHostnames,
          ...(isFinishing
            ? others([
                ...tokens.map((token) => appFor(token.name)),
                ...mailboxApplications.map((candidate) => candidate.domain)
              ])
            : [])
        ])

        if (oldHostnames.size === 0) {
          return undefined
        }

        const applications = mailboxApplications
          .filter((candidate) => oldHostnames.has(candidate.domain))
          .map((candidate) => ({ hostname: candidate.domain, id: candidate.id }))
        const oldTokens = tokens
          .filter((token) => {
            const deployHostname = deployFor(token.name)
            const appHostname = appFor(token.name)

            return (
              (deployHostname !== undefined && oldHostnames.has(deployHostname)) ||
              (appHostname !== undefined && oldHostnames.has(appHostname))
            )
          })
          .map((token) => ({ id: token.id, name: token.name }))

        return { applications, isFinishing, tokens: oldTokens }
      })

    changes.push(
      ...accessPolicyChange(
        desired.people.map((person) => person.email),
        yield* cloudflare.accessPolicyEmails().pipe(withAccessMessage)
      )
    )

    // An application whose session cookie is SameSite=None or has no value
    // gets Lax. Strict is stricter and stays. When the answer has no such
    // field, nothing is planned: an update could not be seen to work, and
    // every plan would show it again.
    const settings = yield* cloudflare
      .accessApplicationSettings(config.app.hostname)
      .pipe(withAccessMessage)

    if (Option.isSome(settings)) {
      const cookie = settings.value.sameSiteCookie

      if (
        Option.isSome(cookie) &&
        (cookie.value === null ||
          cookie.value === '' ||
          cookie.value.toLowerCase() === 'none')
      ) {
        changes.push({
          _tag: 'UpdateAccessApplication',
          applicationId: settings.value.id,
          sameSiteCookie: cookie.value
        })
      }
    }

    // The public unsubscribe page has its own Access application while any
    // app has series, and after that for as long as mail already sent links
    // to it. It is looked up only when series are or were in use.
    const wantsUnsubscribePage = desired.apps.some((app) => app.series !== null)
    const neededUntil = Option.isSome(state)
      ? (state.value.unsubscribePageNeededUntil ?? null)
      : null
    let keepUnsubscribePageUntil: string | null = null

    if (
      wantsUnsubscribePage ||
      current.apps.some((app) => app.series !== null) ||
      (Option.isSome(state) && state.value.hasEnrollments === true)
    ) {
      const pages = yield* cloudflare.unsubscribeApplications().pipe(withAccessMessage)
      const page = Option.fromNullishOr(
        pages.find((candidate) => candidate.domain === unsubscribeDomain(config.app.hostname))
      )

      // Pages of an earlier app.hostname: the app no longer answers there.
      for (const old of pages) {
        if (old.domain !== unsubscribeDomain(config.app.hostname)) {
          changes.push({
            _tag: 'CloseUnsubscribePage',
            applicationId: old.id,
            hostname: old.domain.slice(0, -'/u/*'.length)
          })
        }
      }

      // The bypass policy that opens the page to everyone, when it has one.
      const bypassOf = (applicationId: string) =>
        cloudflare.accessPolicies(applicationId).pipe(
          withAccessMessage,
          Effect.map((policies) =>
            policies.find(
              (policy) => policy.decision === 'bypass' && policy.name === unsubscribePolicyName
            )
          )
        )

      // An open page is checked again on every deploy: the bypass opens
      // whatever the application covers, so when that is more than
      // <hostname>/u/* the bypass goes.
      const checkOpenPage = (applicationId: string, policyId: string) =>
        Effect.gen(function* () {
          const coverage = yield* cloudflare
            .accessApplicationCoverage(applicationId)
            .pipe(withAccessMessage)

          if (
            Option.isSome(coverage) &&
            !coversExactly(coverage.value, unsubscribeDomain(config.app.hostname))
          ) {
            changes.push({
              _tag: 'RemoveUnsubscribeBypass',
              applicationId,
              coverage: describeCoverage(coverage.value),
              hostname: config.app.hostname,
              policyId
            })
          }
        })

      if (wantsUnsubscribePage) {
        const bypass = Option.isSome(page) ? yield* bypassOf(page.value.id) : undefined

        if (Option.isSome(page) && bypass !== undefined) {
          yield* checkOpenPage(page.value.id, bypass.id)
        } else {
          changes.push({
            _tag: 'OpenUnsubscribePage',
            applicationId: Option.isSome(page) ? page.value.id : null,
            hostname: config.app.hostname
          })
        }
      } else if (Option.isSome(page) && neededUntil !== null) {
        keepUnsubscribePageUntil = neededUntil

        const bypass = yield* bypassOf(page.value.id)

        if (bypass !== undefined) {
          yield* checkOpenPage(page.value.id, bypass.id)
        }
      } else if (Option.isSome(page)) {
        changes.push({
          _tag: 'CloseUnsubscribePage',
          applicationId: page.value.id,
          hostname: config.app.hostname
        })
      }
    }

    // App tokens no app uses, and apps whose tokens are all named for
    // another hostname. Only an app that answers knows its apps.
    const accountTokens = Option.isSome(state) ? yield* cloudflare.serviceTokens() : []
    const unusedTokens = Option.isSome(state)
      ? unusedAppTokens(accountTokens, config.app.hostname, current.apps)
      : []
    const desiredAppNames = new Set(desired.apps.map((app) => app.name))
    const movedHostname = Option.isSome(state)
      ? appsMovedHostname(accountTokens, config.app.hostname, current.apps).filter((name) =>
          desiredAppNames.has(name)
        )
      : []

    const deploysApp =
      Option.isNone(version) || version.value !== options.appVersion
    // The version carries a hash of the authentication host, so a change
    // shows without asking the app for its variables.
    const authenticationHostChanged =
      authenticationPartOf(Option.getOrElse(version, () => '')) !==
      authenticationPartOf(options.appVersion)

    // What deploying the app would create, reuse or replace.
    const resources: AppResource[] = []
    let movesFrom: DeployPlan['movesFrom'] = undefined

    if (deploysApp) {
      const database = yield* cloudflare.findDatabase(resourceName)
      const bucket = yield* cloudflare.findBucket(resourceName)
      const application = yield* cloudflare.findAccessApplication(
        config.app.hostname
      )
      const worker = yield* cloudflare.workerExists(workerName)

      resources.push(
        {
          _tag: 'Database',
          name: resourceName,
          state: Option.isSome(database) ? 'use' : 'create'
        },
        { _tag: 'Bucket', name: resourceName, state: bucket ? 'use' : 'create' },
        {
          _tag: 'AccessApplication',
          name: config.app.hostname,
          state: Option.isSome(application) ? 'use' : 'create'
        }
      )

      // The rule: a Worker with our name that the app does not answer for,
      // and that has no Access application on our hostname, belongs to
      // someone else. (A first deploy that stopped half way has the Access
      // application, so it passes.) Two known misjudgements:
      // - our own app, after app.hostname changed: no Access application on
      //   the new hostname yet. The tokens tell this apart, see below.
      // - a foreign Worker that has an Access application on our hostname is
      //   taken for ours.
      if (worker && Option.isNone(version) && Option.isNone(application)) {
        if (!options.takeOver) {
          const tokens = yield* cloudflare.serviceTokens()
          const other = tokens
            .map((token) => hostnameOfDeployToken(token.name))
            .map((found) => (found === undefined ? undefined : printable(found)))
            .find(
              (found) => found !== undefined && found !== config.app.hostname
            )

          return yield* new DeployBlocked({
            message:
              other === undefined
                ? foreignWorkerMessage
                : `A ${productName} app is already deployed at ${other}. Changing app.hostname moves the app; run deploy with --take-over to replace the Worker and set up ${config.app.hostname}.`
          })
        }

        resources.push({ _tag: 'Worker', name: workerName, state: 'replace' })
      }

      // Our Worker, and the app does not answer at this hostname: when deploy
      // credentials are named for another hostname, the app is moving from
      // there.
      if (worker && Option.isNone(version)) {
        movesFrom = yield* leftAtOldHostnames(
          config.app.hostname,
          yield* cloudflare.serviceTokens(),
          false
        )
      }
    }

    // The app answers at this hostname: what Courier Crow made for another
    // hostname is left from a move that stopped halfway, and goes now.
    if (Option.isSome(version) && Option.isSome(state)) {
      movesFrom = yield* leftAtOldHostnames(config.app.hostname, accountTokens, true)
    }

    const desiredApps = new Set(desired.apps.map((app) => app.name))
    const purging = current.mailboxes
      .filter((mailbox) => mailbox.state === 'purging')
      .map((mailbox) => mailbox.address)
    const mail = planChanges(desired, current)
    const currentAppNames = new Set(current.apps.map((app) => app.name))
    const moved = mail.flatMap((change) =>
      change._tag === 'AddApp' && currentAppNames.has(change.name)
        ? [change.name]
        : []
    )

    const deliveryProblems = yield* planDeliveryProblems(desired.domains)

    changes.push(...deliveryProblems.changes)

    return {
      ...(deliveryProblems.note === undefined
        ? {}
        : { deliveryProblemsNote: deliveryProblems.note }),
      ...(movedHostname.length === 0 ? {} : { appsMovedHostname: movedHostname }),
      ...(keepUnsubscribePageUntil === null ? {} : { keepUnsubscribePageUntil }),
      ...(moved.length === 0 ? {} : { movedApps: moved }),
      ...(movesFrom === undefined ? {} : { movesFrom }),
      ...(purging.length === 0 ? {} : { purgingMailboxes: purging }),
      ...(unusedTokens.length === 0 ? {} : { unusedAppTokens: unusedTokens }),
      ...(authenticationHostChanged
        ? { authenticationHost: { to: config.app.authenticationHost ?? null } }
        : {}),
      app: deploysApp ? 'deploy' : 'unchanged',
      appsWithoutCredentials: current.apps
        .filter((app) => app.clientId === null && desiredApps.has(app.name))
        .map((app) => app.name),
      cloudflare: changes,
      currentPeople: current.people,
      mail,
      resources
    }
  })
}
