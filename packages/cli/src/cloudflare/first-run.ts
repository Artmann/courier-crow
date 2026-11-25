import { randomUUID } from 'node:crypto'
import {
  chmod,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import { join } from 'node:path'

import { desiredState } from '@couriercrow/core'
import type { EmailAddress, MailConfig } from '@couriercrow/core'
import { Effect, Option, Schema } from 'effect'

import { readCredentials } from '../environment'
import { ciCredentialsMessage, MailboxApiError } from '../mailbox-api'
import type { AccessCredentials } from '../mailbox-api'
import {
  credentialsPath,
  deployPolicyName,
  deployTokenName,
  localFolder,
  peoplePolicyName,
  resourceName
} from '../product'
import { Cloudflare, CloudflareError } from './cloudflare-client'
import type {
  AccessPolicy,
  AccessPolicyInput,
  ServiceTokenSummary
} from './cloudflare-client'

// A local step failed, such as writing a file.
export class DeployFailed extends Schema.TaggedError<DeployFailed>()(
  'DeployFailed',
  { message: Schema.String }
) {}

// The deploy token is named for the app, so a token that no policy uses can
// be told from the tokens of anything else.
export { deployPolicyName, deployTokenName, peoplePolicyName, resourceName }

export const credentialsMissingMessage = `Created new deploy credentials because ${credentialsPath} was missing.`

export const credentialsMismatchMessage =
  'Created new deploy credentials because the saved ones do not match the Access policy.'

// What the Worker needs to know about the account before it is deployed.
export interface AppSetup {
  accessAudience: string
  accessTeamDomain: string
  // The people policy is already in place, so the later change can be skipped.
  accessPolicyApplied: boolean
  // Set when the Access application existed but its deploy credentials had to
  // be created again: the file was missing, or it did not match the policy.
  credentialsReplaced: 'missing' | 'mismatch' | undefined
  databaseId: string
  deployClientId: string
}

function failedToWrite(path: string, reason: unknown): DeployFailed {
  const detail = reason instanceof Error ? reason.message : String(reason)

  return new DeployFailed({
    message: `Could not write ${path}: ${detail}. Check the folder permissions and run deploy again.`
  })
}

// The folder is for the owner only. The file is created with mode 600 under a
// temporary name and then renamed, so a failed write leaves the old file and
// no secret is ever readable by others, not even for a moment.
export function writeCredentials(
  directory: string,
  credentials: AccessCredentials
): Effect.Effect<void, DeployFailed> {
  const folder = join(directory, localFolder)
  const path = join(folder, 'credentials.json')
  const temporary = join(folder, `credentials.json.${randomUUID()}.tmp`)

  return Effect.tryPromise({
    try: async () => {
      await mkdir(folder, { mode: 0o700, recursive: true })

      // A folder that exists may have a looser mode. A stricter one stays.
      if (((await stat(folder)).mode & 0o077) !== 0) {
        await chmod(folder, 0o700)
      }

      // Temp files of runs that crashed hold secrets that nobody uses.
      for (const name of await readdir(folder)) {
        if (/^credentials\.json\..+\.tmp$/.test(name)) {
          await rm(join(folder, name), { force: true })
        }
      }

      try {
        await writeFile(
          temporary,
          `${JSON.stringify(credentials, null, 2)}\n`,
          { flag: 'wx', mode: 0o600 }
        )
        await rename(temporary, path)
      } catch (error) {
        await rm(temporary, { force: true })

        throw error
      }
    },
    catch: (reason) => failedToWrite(credentialsPath, reason)
  })
}

// Adds .courier-crow/ to the .gitignore next to the config file. The file is
// created when it is missing. The line is added only once.
export function ensureIgnored(
  directory: string
): Effect.Effect<void, DeployFailed> {
  const path = join(directory, '.gitignore')

  return Effect.tryPromise({
    try: async () => {
      const file = Bun.file(path)
      const content = (await file.exists()) ? await file.text() : ''
      const present = content
        .split('\n')
        .some((line) => [localFolder, `${localFolder}/`].includes(line.trim()))

      if (present) {
        return
      }

      const separator = content === '' || content.endsWith('\n') ? '' : '\n'

      await Bun.write(path, `${content}${separator}${localFolder}/\n`)
    },
    catch: (reason) => failedToWrite('.gitignore', reason)
  })
}

// Creates the policy or updates the one with the same name.
export function savePolicy(
  application: string,
  existing: readonly AccessPolicy[],
  policy: AccessPolicyInput
) {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    const found = existing.find(
      (candidate) =>
        candidate.name === policy.name && candidate.decision === policy.decision
    )

    if (found === undefined) {
      return yield* cloudflare.createAccessPolicy(application, policy)
    }

    return yield* cloudflare.updateAccessPolicy(application, found.id, policy)
  })
}

function peoplePolicy(emails: readonly EmailAddress[]): AccessPolicyInput {
  return {
    decision: 'allow',
    include: emails.map((email) => ({ _tag: 'Email' as const, email })),
    name: peoplePolicyName
  }
}

// Makes the Access policy allow exactly these people.
export function setPeoplePolicy(
  application: string,
  emails: readonly EmailAddress[]
) {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    const existing = yield* cloudflare.accessPolicies(application)

    yield* savePolicy(application, existing, peoplePolicy(emails))
  })
}

// Whether the saved credentials are the token that the deploy policy lets
// through. Otherwise the Worker would be deployed with credentials that
// nothing can use.
function credentialsMatch(
  stored: AccessCredentials,
  tokens: readonly ServiceTokenSummary[],
  policies: readonly AccessPolicy[]
): boolean {
  const token = tokens.find((candidate) => candidate.clientId === stored.clientId)
  const policy = policies.find(
    (candidate) =>
      candidate.name === deployPolicyName &&
      candidate.decision === 'non_identity'
  )

  return (
    token !== undefined &&
    policy !== undefined &&
    policy.serviceTokenIds.includes(token.id)
  )
}

// Everything that has to exist before the Worker is deployed, so the app is
// never reachable without Access: the database, the bucket, the Access
// application with its policies and the deploy credentials. Every step looks
// for what exists and reuses it.
export { ciCredentialsMessage }

export interface PrepareOptions {
  // False in a run without a terminal: new deploy credentials would be
  // written to a folder nobody keeps (CI), so the deploy stops instead.
  canCreateCredentials: boolean
  // COURIER_CROW_DEPLOY_CLIENT_ID and _SECRET win over the file.
  environment: Readonly<Record<string, string | undefined>>
}

export function prepareApp(
  config: MailConfig,
  directory: string,
  options: PrepareOptions = { canCreateCredentials: true, environment: {} }
): Effect.Effect<
  AppSetup,
  CloudflareError | DeployFailed | MailboxApiError,
  Cloudflare
> {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    const hostname = config.app.hostname
    const emails = desiredState(config).people.map((person) => person.email)

    // Whether the saved credentials can be used is known before anything is
    // created, so a run that may not create them changes nothing.
    const stored = yield* readCredentials(directory, options.environment)
    const found = yield* cloudflare.findAccessApplication(hostname)
    const foundPolicies = Option.isSome(found)
      ? yield* cloudflare.accessPolicies(found.value.id)
      : []
    const tokens = yield* cloudflare.serviceTokens()

    // The secret of a service token is shown once, so a token can only be
    // reused when the file with its secret is there and the policy knows it.
    const reuse =
      Option.isSome(found) &&
      Option.isSome(stored) &&
      credentialsMatch(stored.value, tokens, foundPolicies)

    if (!reuse && !options.canCreateCredentials) {
      return yield* new DeployFailed({ message: ciCredentialsMessage })
    }

    const database = yield* cloudflare.findDatabase(resourceName)
    const databaseId = Option.isSome(database)
      ? database.value
      : yield* cloudflare.createDatabase(resourceName)

    if (!(yield* cloudflare.findBucket(resourceName))) {
      yield* cloudflare.createBucket(resourceName)
    }

    const accessTeamDomain = yield* cloudflare.accessTeamDomain()
    const application = Option.isSome(found)
      ? found.value
      : yield* cloudflare.createAccessApplication(hostname)
    const policies = Option.isSome(found)
      ? foundPolicies
      : yield* cloudflare.accessPolicies(application.id)

    let credentials: AccessCredentials

    if (reuse && Option.isSome(stored)) {
      credentials = stored.value
    } else {
      // Tokens of earlier runs that failed before their policy was made.
      for (const orphan of tokens.filter(
        (token) =>
          token.name === deployTokenName(hostname) &&
          !policies.some((policy) => policy.serviceTokenIds.includes(token.id))
      )) {
        yield* cloudflare.deleteServiceToken(orphan.id)
      }

      const token = yield* cloudflare.createServiceToken(
        deployTokenName(hostname)
      )

      // The token needs its policy before the credentials are saved. If
      // anything fails in between, the next run creates a new token.
      yield* savePolicy(application.id, policies, {
        decision: 'non_identity',
        include: [{ _tag: 'ServiceToken', tokenId: token.id }],
        name: deployPolicyName
      })

      credentials = {
        clientId: token.clientId,
        clientSecret: token.clientSecret
      }

      yield* writeCredentials(directory, credentials)
    }

    yield* savePolicy(application.id, policies, peoplePolicy(emails))

    return {
      accessAudience: application.audience,
      accessPolicyApplied: true,
      accessTeamDomain,
      credentialsReplaced: !Option.isSome(found)
        ? undefined
        : Option.isNone(stored)
          ? 'missing'
          : reuse
            ? undefined
            : 'mismatch',
      databaseId,
      deployClientId: credentials.clientId
    }
  })
}
