import { chmod, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { desiredState } from '@mailbox/core'
import type { EmailAddress, MailConfig } from '@mailbox/core'
import { Effect, Option, Schema } from 'effect'

import { readCredentials } from '../environment'
import { MailboxApiError } from '../mailbox-api'
import type { AccessCredentials } from '../mailbox-api'
import { Cloudflare, CloudflareError } from './cloudflare-client'
import type { AccessPolicy, AccessPolicyInput } from './cloudflare-client'

// A local step failed, such as writing a file.
export class DeployFailed extends Schema.TaggedError<DeployFailed>()(
  'DeployFailed',
  { message: Schema.String }
) {}

// The name of the D1 database and the R2 bucket.
export const resourceName = 'mailbox'

export const peoplePolicyName = 'Mailbox people'
export const deployPolicyName = 'Mailbox deploy'
export const deployTokenName = 'Mailbox deploy'

export const credentialsMissingMessage =
  'Created new deploy credentials because .mailbox/credentials.json was missing.'

// What the Worker needs to know about the account before it is deployed.
export interface AppSetup {
  accessAudience: string
  accessTeamDomain: string
  // The people policy is already in place, so the later change can be skipped.
  accessPolicyApplied: boolean
  // Set when the deploy credentials were created although the Access
  // application existed.
  credentialsReplaced: boolean
  databaseId: string
  deployClientId: string
}

function failedToWrite(path: string, reason: unknown): DeployFailed {
  const detail = reason instanceof Error ? reason.message : String(reason)

  return new DeployFailed({
    message: `Could not write ${path}: ${detail}. Check the folder permissions and run deploy again.`
  })
}

// The file is readable by the owner only.
export function writeCredentials(
  directory: string,
  credentials: AccessCredentials
): Effect.Effect<void, DeployFailed> {
  const folder = join(directory, '.mailbox')
  const path = join(folder, 'credentials.json')

  return Effect.tryPromise({
    try: async () => {
      await mkdir(folder, { recursive: true })
      await Bun.write(path, `${JSON.stringify(credentials, null, 2)}\n`, {
        mode: 0o600
      })
      // A file that existed keeps its old mode otherwise.
      await chmod(path, 0o600)
    },
    catch: (reason) => failedToWrite('.mailbox/credentials.json', reason)
  })
}

// Adds .mailbox/ to the .gitignore next to the config file. The file is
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
        .some((line) => ['.mailbox', '.mailbox/'].includes(line.trim()))

      if (present) {
        return
      }

      const separator = content === '' || content.endsWith('\n') ? '' : '\n'

      await Bun.write(path, `${content}${separator}.mailbox/\n`)
    },
    catch: (reason) => failedToWrite('.gitignore', reason)
  })
}

// Creates the policy or updates the one with the same name.
function savePolicy(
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

// Everything that has to exist before the Worker is deployed, so the app is
// never reachable without Access: the database, the bucket, the Access
// application with its policies and the deploy credentials. Every step looks
// for what exists and reuses it.
export function prepareApp(
  config: MailConfig,
  directory: string
): Effect.Effect<
  AppSetup,
  CloudflareError | DeployFailed | MailboxApiError,
  Cloudflare
> {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    const hostname = config.app.hostname
    const emails = desiredState(config).people.map((person) => person.email)

    const database = yield* cloudflare.findDatabase(resourceName)
    const databaseId = Option.isSome(database)
      ? database.value
      : yield* cloudflare.createDatabase(resourceName)

    if (!(yield* cloudflare.findBucket(resourceName))) {
      yield* cloudflare.createBucket(resourceName)
    }

    const accessTeamDomain = yield* cloudflare.accessTeamDomain()
    const stored = yield* readCredentials(directory)
    const found = yield* cloudflare.findAccessApplication(hostname)
    const application = Option.isSome(found)
      ? found.value
      : yield* cloudflare.createAccessApplication(hostname)

    // The secret of a service token is shown once, so a token can only be
    // reused when the file with its secret is there.
    const reuse = Option.isSome(found) && Option.isSome(stored)
    const policies = yield* cloudflare.accessPolicies(application.id)

    let credentials: AccessCredentials

    if (reuse) {
      credentials = stored.value
    } else {
      const token = yield* cloudflare.createServiceToken(deployTokenName)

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

      yield* ensureIgnored(directory)
      yield* writeCredentials(directory, credentials)
    }

    yield* savePolicy(application.id, policies, peoplePolicy(emails))

    return {
      accessAudience: application.audience,
      accessPolicyApplied: true,
      accessTeamDomain,
      credentialsReplaced: Option.isSome(found) && Option.isNone(stored),
      databaseId,
      deployClientId: credentials.clientId
    }
  })
}
