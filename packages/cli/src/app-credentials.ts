import type { CurrentState } from '@couriercrow/core'
import { Effect, Option } from 'effect'

import { Cloudflare, CloudflareError } from './cloudflare/cloudflare-client'
import type {
  AccessPolicy,
  ServiceTokenSummary
} from './cloudflare/cloudflare-client'
import { DeployFailed, savePolicy } from './cloudflare/first-run'
import { MailboxApi, MailboxApiError } from './mailbox-api'
import { printable } from './printable'
import { appOfAppToken, appsPolicyName, appTokenName } from './product'
import { Terminal } from './terminal'

// Every app sends with its own Access service token. The tokens of all apps
// are in one non-identity policy, apart from the deploy token's policy. The
// secret of a token is shown once, when it is made, and never written to
// disk. A token is named for the app and the hostname, so the tokens of one
// deployment are told from everything else in the account.

export { appsPolicyName, appTokenName }

export interface AppCredentials {
  clientId: string
  clientSecret: string
  name: string
}

interface AppToken extends ServiceTokenSummary {
  app: string
}

// Tokens named for an app of this deployment that no app uses: left by a
// removed app, a deploy that stopped, or a rotate whose clean-up failed.
// Deploy deletes them.
export function unusedAppTokens(
  tokens: readonly ServiceTokenSummary[],
  hostname: string,
  apps: CurrentState['apps']
): { app: string; id: string }[] {
  const inUse = new Set(
    apps.flatMap((app) => (app.clientId === null ? [] : [app.clientId]))
  )

  return appTokens(tokens, hostname)
    .filter((token) => !inUse.has(token.clientId))
    .map((token) => ({ app: token.app, id: token.id }))
}

// Apps that have a token, but none of their tokens is named for this
// hostname: app.hostname changed, so the Access application is new and lets
// none of them through. They get new credentials. Empty while any token is
// named for the hostname.
export function appsMovedHostname(
  tokens: readonly ServiceTokenSummary[],
  hostname: string,
  apps: CurrentState['apps']
): string[] {
  return appTokens(tokens, hostname).length > 0
    ? []
    : apps.filter((app) => app.clientId !== null).map((app) => app.name)
}

// The tokens of this deployment's apps, with the app each is named for.
function appTokens(
  tokens: readonly ServiceTokenSummary[],
  hostname: string
): AppToken[] {
  return tokens.flatMap((token) => {
    const named = appOfAppToken(token.name)

    return named?.hostname === hostname ? [{ ...token, app: named.app }] : []
  })
}

// The block that tells the person what to put in the app's environment.
// The values come from Cloudflare, so they are made printable.
export function credentialLines(
  hostname: string,
  credentials: AppCredentials
): string[] {
  return [
    '',
    `App ${credentials.name} can now send mail. Store these in the app's environment. The secret is shown only once.`,
    `  COURIER_CROW_URL=https://${hostname}`,
    `  COURIER_CROW_CLIENT_ID=${printable(credentials.clientId)}`,
    `  COURIER_CROW_CLIENT_SECRET=${printable(credentials.clientSecret)}`
  ]
}

export function printCredentials(
  hostname: string,
  list: readonly AppCredentials[]
) {
  return Effect.gen(function* () {
    const terminal = yield* Terminal

    for (const credentials of list) {
      for (const line of credentialLines(hostname, credentials)) {
        yield* terminal.print(line)
      }
    }
  })
}

// The Access application with its policies and the account's tokens.
function loadAccess(hostname: string) {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    const application = yield* cloudflare.findAccessApplication(hostname)

    if (Option.isNone(application)) {
      return yield* new DeployFailed({
        message: `The Access application for ${hostname} was not found. Run bunx couriercrow deploy to create it.`
      })
    }

    const policies = yield* cloudflare.accessPolicies(application.value.id)
    const tokens = yield* cloudflare.serviceTokens()

    return { applicationId: application.value.id, policies, tokens }
  })
}

// Makes the apps policy let exactly these tokens through. Without tokens the
// policy goes: Access does not take a policy that includes nobody. Nothing is
// written when the policy is right already.
function setAppsPolicy(
  applicationId: string,
  policies: readonly AccessPolicy[],
  tokenIds: readonly string[]
) {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    const found = policies.find(
      (policy) =>
        policy.name === appsPolicyName && policy.decision === 'non_identity'
    )
    const wanted = new Set(tokenIds)

    if (
      found !== undefined &&
      found.serviceTokenIds.length === wanted.size &&
      found.serviceTokenIds.every((id) => wanted.has(id))
    ) {
      return
    }

    if (wanted.size === 0) {
      if (found !== undefined) {
        yield* skipGone(cloudflare.deleteAccessPolicy(applicationId, found.id))
      }

      return
    }

    yield* savePolicy(applicationId, policies, {
      decision: 'non_identity',
      include: [...wanted].map((tokenId) => ({
        _tag: 'ServiceToken' as const,
        tokenId
      })),
      name: appsPolicyName
    })
  })
}

// Something that is gone already does not need deleting.
function skipGone(effect: Effect.Effect<void, CloudflareError>) {
  return effect.pipe(
    Effect.catchIf(
      (error) => error.kind === 'notFound',
      () => Effect.void
    )
  )
}

function deleteTokens(tokens: readonly ServiceTokenSummary[]) {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare

    for (const token of tokens) {
      yield* skipGone(cloudflare.deleteServiceToken(token.id))
    }
  })
}

// Runs after deploy posted the mail changes, so the API knows every app.
// An app without a client id gets a new token in the apps policy, and the
// API is told its client id. Tokens no app uses go: those of removed apps,
// and those of a deploy that stopped before the API knew them. Gives the
// credentials the API now uses. When saving one fails, the ones saved before
// it are printed, so no working secret is lost, and the run fails.
//
// Without a terminal (CI) a new secret would land in a log, so no app gets
// one: needTerminal names the apps that need a deploy from a terminal.
export function applyAppCredentials(hostname: string, canShowSecrets = true) {
  return Effect.gen(function* () {
    const api = yield* MailboxApi
    const cloudflare = yield* Cloudflare
    const terminal = yield* Terminal
    const state = yield* api.currentState()

    if (Option.isNone(state)) {
      return yield* new MailboxApiError({
        message: `The Courier Crow app at ${hostname} did not answer, so no app got credentials. Run deploy again.`
      })
    }

    const access = yield* loadAccess(hostname)
    const ours = appTokens(access.tokens, hostname)
    const inUse = new Set(
      state.value.apps.flatMap((app) => (app.clientId === null ? [] : [app.clientId]))
    )
    const stale = ours.filter((token) => !inUse.has(token.clientId))
    const kept = ours.filter((token) => inUse.has(token.clientId))
    const moved = new Set(appsMovedHostname(access.tokens, hostname, state.value.apps))
    const issued: AppCredentials[] = []
    const needTerminal: string[] = []

    for (const app of state.value.apps.filter(
      (candidate) => candidate.clientId === null || moved.has(candidate.name)
    )) {
      if (!canShowSecrets) {
        needTerminal.push(app.name)

        continue
      }

      if (moved.has(app.name)) {
        yield* terminal.print(`App ${app.name} got new credentials because the app moved to ${hostname}.`)
      } else if (stale.some((token) => token.app === app.name)) {
        yield* terminal.print(
          `App ${app.name} got new credentials because the previous deploy did not finish.`
        )
      }

      const token = yield* cloudflare.createServiceToken(
        appTokenName(app.name, hostname)
      )

      issued.push({
        clientId: token.clientId,
        clientSecret: token.clientSecret,
        name: app.name
      })

      kept.push({
        app: app.name,
        clientId: token.clientId,
        id: token.id,
        name: appTokenName(app.name, hostname)
      })
    }

    yield* setAppsPolicy(
      access.applicationId,
      access.policies,
      kept.map((token) => token.id)
    )
    yield* deleteTokens(stale)

    const saved: AppCredentials[] = []

    for (const credentials of issued) {
      yield* saveAppClient(credentials).pipe(
        Effect.catch(() =>
          printCredentials(hostname, saved).pipe(
            Effect.andThen(
              Effect.fail(new MailboxApiError({ message: notSavedMessage(credentials.name) }))
            )
          )
        )
      )

      saved.push(credentials)
    }

    return { needTerminal, saved }
  })
}

export function appNeedsTerminalMessage(app: string): string {
  return `App ${app} needs credentials. Run bunx couriercrow deploy from a terminal to create and see them.`
}

// Deploy's message, the same whether the save was refused or could not be
// checked: the next deploy shows which.
export function notSavedMessage(app: string): string {
  return `Could not save the credentials of ${app}. Run deploy again. If it prints no credentials for ${app}, run bunx couriercrow rotate-app-secret ${app}.`
}

// notSaved: the API answered and does not use the new token.
// unconfirmed: neither the save nor the check got an answer, so the API may
// use the new token or the old one.
type SaveFailure = { _tag: 'NotSaved' } | { _tag: 'Unconfirmed' }

// Tells the API which token the app uses. When the call fails, the API may
// still have applied it and only the answer was lost, so the state is read
// again: an app that has the new client id counts as saved, so its secret is
// printed and not lost.
function saveAppClient(credentials: AppCredentials) {
  return Effect.gen(function* () {
    const api = yield* MailboxApi

    yield* api
      .applyChanges([
        {
          _tag: 'SetAppClient',
          clientId: credentials.clientId,
          name: credentials.name
        }
      ])
      .pipe(
        Effect.catch(() =>
          Effect.gen(function* () {
            const state = yield* api.currentState().pipe(
              Effect.map((value) => (Option.isSome(value) ? value : null)),
              Effect.catch(() => Effect.succeed(null))
            )

            if (state === null) {
              return yield* Effect.fail<SaveFailure>({ _tag: 'Unconfirmed' })
            }

            const app = state.value.apps.find((candidate) => candidate.name === credentials.name)

            if (app?.clientId !== credentials.clientId) {
              return yield* Effect.fail<SaveFailure>({ _tag: 'NotSaved' })
            }
          })
        )
      )
  })
}

// Gives one app a new token, in an order where a failure at any step leaves
// the app able to send with its old secret or with the new one that was
// printed: create the new token, add it to the apps policy beside the old
// one, tell the API, print the new values, then take the old token out of
// the policy and delete it (a failure there is only a warning). `apps` are
// the apps the API has now.
export function rotateAppToken(
  name: string,
  hostname: string,
  apps: CurrentState['apps']
) {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    const terminal = yield* Terminal
    const inUse = new Set(
      apps.flatMap((app) => (app.clientId === null ? [] : [app.clientId]))
    )
    const access = yield* loadAccess(hostname)
    const ours = appTokens(access.tokens, hostname)
    const others = ours.filter(
      (candidate) => candidate.app !== name && inUse.has(candidate.clientId)
    )
    const old = ours.filter((candidate) => candidate.app === name)

    // Until the API uses the new token, the old one stays in the policy, so a
    // failure up to here leaves the app sending with its old secret.
    const token = yield* cloudflare.createServiceToken(appTokenName(name, hostname))

    yield* setAppsPolicy(access.applicationId, access.policies, [
      ...others.map((candidate) => candidate.id),
      ...old
        .filter((candidate) => inUse.has(candidate.clientId))
        .map((candidate) => candidate.id),
      token.id
    ])

    const credentials: AppCredentials = {
      clientId: token.clientId,
      clientSecret: token.clientSecret,
      name
    }

    yield* saveAppClient(credentials).pipe(
      Effect.mapError(
        (failure) =>
          new MailboxApiError({
            message:
              failure._tag === 'NotSaved'
                ? `Could not save the new secret of ${name}. The current secret still works. Run bunx couriercrow rotate-app-secret ${name} again.`
                : `Could not confirm that the new credentials of ${name} were saved. If ${name} can no longer send, run bunx couriercrow rotate-app-secret ${name} again.`
          })
      )
    )

    // The new secret works from here on, so it is shown before the clean-up,
    // which can only leave an unused token behind.
    yield* printCredentials(hostname, [credentials])

    yield* Effect.gen(function* () {
      const policies = yield* cloudflare.accessPolicies(access.applicationId)

      yield* setAppsPolicy(access.applicationId, policies, [
        ...others.map((candidate) => candidate.id),
        token.id
      ])
      yield* deleteTokens(old)
    }).pipe(
      Effect.catch(() =>
        terminal.warn(
          `The old credentials of ${name} could not be deleted. They no longer work for sending. Run deploy to clean up.`
        )
      )
    )

    return credentials
  })
}
