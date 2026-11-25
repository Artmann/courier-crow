import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { Effect, Option, Schema } from 'effect'

import { MailboxApiError } from './mailbox-api'
import type { AccessCredentials } from './mailbox-api'
import { tokenInstructions } from './permissions'
import { credentialsPath, localFolder } from './product'

export class MissingEnvironment extends Schema.TaggedError<MissingEnvironment>()(
  'MissingEnvironment',
  { message: Schema.String }
) {}

export function readCloudflareSettings(
  environment: Readonly<Record<string, string | undefined>>
): Effect.Effect<{ accountId: string; token: string }, MissingEnvironment> {
  const accountId = environment['CLOUDFLARE_ACCOUNT_ID'] ?? ''
  const token = environment['CLOUDFLARE_API_TOKEN'] ?? ''
  const missing = [
    ...(token === '' ? ['CLOUDFLARE_API_TOKEN'] : []),
    ...(accountId === '' ? ['CLOUDFLARE_ACCOUNT_ID'] : [])
  ]

  return missing.length === 0
    ? Effect.succeed({ accountId, token })
    : Effect.fail(
        new MissingEnvironment({
          message: `Set ${missing.join(' and ')} before running crow. ${tokenInstructions}`
        })
      )
}

const credentialsFile = Schema.Struct({
  clientId: Schema.String,
  clientSecret: Schema.String
})

// The same file, read when it is needed. Deploy writes it while it runs, so
// the API client reads it again for every request. A file that is missing or
// not valid counts as no credentials.
export function readCredentialsSync(
  directory: string
): Option.Option<AccessCredentials> {
  try {
    const content: unknown = JSON.parse(
      readFileSync(join(directory, localFolder, 'credentials.json'), 'utf8')
    )

    return Schema.decodeUnknownOption(credentialsFile)(content)
  } catch {
    return Option.none()
  }
}

// The Access service token that deploy saved. Without the file the app is
// treated as not deployed.
export function readCredentials(
  directory: string
): Effect.Effect<Option.Option<AccessCredentials>, MailboxApiError> {
  return Effect.gen(function* () {
    const file = Bun.file(join(directory, localFolder, 'credentials.json'))
    const exists = yield* Effect.promise(() => file.exists())

    if (!exists) {
      return Option.none()
    }

    const content: unknown = yield* Effect.tryPromise({
      try: () => file.json(),
      catch: () =>
        new MailboxApiError({
          message: `Could not read ${credentialsPath}. Delete the file and run deploy again.`
        })
    })

    return yield* Schema.decodeUnknownEffect(credentialsFile)(content).pipe(
      Effect.map(Option.some),
      Effect.mapError(
        () =>
          new MailboxApiError({
            message: `${credentialsPath} must contain clientId and clientSecret. Delete the file and run deploy again.`
          })
      )
    )
  })
}
