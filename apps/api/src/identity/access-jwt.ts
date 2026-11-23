import { EmailAddress } from '@mailbox/core'
import { Cache, Context, Effect, Exit, Layer, Option, Schema } from 'effect'

import { notSignedInMessage, NotSignedIn } from '../http-errors'
import { Identity } from './identity'
import type { Caller } from './identity'

// Cloudflare Access puts a signed token (a JWT) in the Cf-Access-Jwt-Assertion
// header of every request that passes the Access policy. A person's token has
// an email claim. A service token's has no email and carries the client id in
// common_name. The signing keys are published at
// https://<team domain>/cdn-cgi/access/certs.

export interface AccessSettings {
  // The audience tag of the Access application.
  audience: string
  // Client id of the service token the deploy command uses.
  deployClientId: string
  // For example "acme.cloudflareaccess.com".
  teamDomain: string
}

export interface AccessKey {
  e: string
  kid: string
  kty: string
  n: string
}

export class AccessKeysUnavailable extends Schema.TaggedError<AccessKeysUnavailable>()(
  'AccessKeysUnavailable',
  { message: Schema.String }
) {}

interface AccessKeysShape {
  fetch: () => Effect.Effect<readonly AccessKey[], AccessKeysUnavailable>
}

// Where the signing keys come from. Tests provide their own.
export class AccessKeys extends Context.Service<AccessKeys, AccessKeysShape>()(
  'AccessKeys'
) {}

const keysResponse = Schema.Struct({
  keys: Schema.Array(
    Schema.Struct({
      e: Schema.String,
      kid: Schema.String,
      kty: Schema.String,
      n: Schema.String
    })
  )
})
const decodeKeysResponse = Schema.decodeUnknownSync(keysResponse)

export const AccessKeysFetch = (
  teamDomain: string
): Layer.Layer<AccessKeys> =>
  Layer.succeed(
    AccessKeys,
    AccessKeys.of({
      fetch: () =>
        Effect.tryPromise({
          try: async () => {
            const response = await fetch(
              `https://${teamDomain}/cdn-cgi/access/certs`,
              { signal: AbortSignal.timeout(5000) }
            )

            if (!response.ok) {
              throw new Error(`The key endpoint answered ${response.status}.`)
            }

            return decodeKeysResponse(await response.json()).keys
          },
          catch: (cause) =>
            new AccessKeysUnavailable({
              message: `Could not load the Access signing keys: ${
                cause instanceof Error ? cause.message : 'unknown error'
              }`
            })
        })
    })
  )

const keyLifetime = '1 hour'
const maxKeys = 10
const algorithm = { hash: 'SHA-256', name: 'RSASSA-PKCS1-v1_5' } as const

const Claims = Schema.Struct({
  aud: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
  common_name: Schema.optional(Schema.String),
  email: Schema.optional(Schema.String),
  exp: Schema.Number,
  iss: Schema.String,
  nbf: Schema.optional(Schema.Number)
})
const Header = Schema.Struct({ alg: Schema.String, kid: Schema.String })
const decodeClaims = Schema.decodeUnknownOption(Claims)
const decodeEmailAddress = Schema.decodeUnknownOption(EmailAddress)
const decodeHeader = Schema.decodeUnknownOption(Header)

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    const padded = value
      .replaceAll('-', '+')
      .replaceAll('_', '/')
      .padEnd(Math.ceil(value.length / 4) * 4, '=')

    return Uint8Array.from(atob(padded), (character) =>
      character.charCodeAt(0)
    )
  } catch {
    return null
  }
}

function decodeJson(value: string): unknown {
  const bytes = decodeBase64Url(value)

  if (bytes === null) {
    return null
  }

  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return null
  }
}

async function importKey(key: AccessKey): Promise<CryptoKey | null> {
  if (key.kty !== 'RSA') {
    return null
  }

  try {
    return await crypto.subtle.importKey(
      'jwk',
      { alg: 'RS256', e: key.e, ext: true, kty: 'RSA', n: key.n },
      algorithm,
      false,
      ['verify']
    )
  } catch {
    return null
  }
}

type SigningKeys = ReadonlyMap<string, CryptoKey>

// Checks the token and answers who is calling. Everything that is wrong with
// the token ends as NotSignedIn.
export const IdentityAccessWithKeys = (
  settings: AccessSettings
): Layer.Layer<Identity, never, AccessKeys> =>
  Layer.effect(
    Identity,
    Effect.gen(function* () {
      const accessKeys = yield* AccessKeys

      // One entry holds all keys (at most ten). A failed fetch is not kept, so
      // the next request tries again.
      const cache = yield* Cache.makeWith<'keys', SigningKeys, AccessKeysUnavailable>(
        () =>
          Effect.gen(function* () {
            const fetched = yield* accessKeys.fetch()
            const keys = new Map<string, CryptoKey>()

            for (const key of fetched.slice(0, maxKeys)) {
              const imported = yield* Effect.promise(() => importKey(key))

              if (imported !== null) {
                keys.set(key.kid, imported)
              }
            }

            return keys as SigningKeys
          }),
        {
          capacity: 1,
          timeToLive: (exit) => (Exit.isSuccess(exit) ? keyLifetime : 0)
        }
      )

      const loadKeys = Cache.get(cache, 'keys').pipe(
        // Without keys nobody can be checked. That is our problem, not the
        // caller's, so it ends as a 500.
        Effect.tapError((error) => Effect.logError(error.message)),
        Effect.orDie
      )

      const findKey = (kid: string) =>
        Effect.gen(function* () {
          const known = (yield* loadKeys).get(kid)

          if (known !== undefined) {
            return Option.some(known)
          }

          // The team may have rotated its keys. Look once more.
          yield* Cache.invalidate(cache, 'keys')

          return Option.fromNullishOr((yield* loadKeys).get(kid))
        })

      const notSignedIn = Effect.fail(
        new NotSignedIn({ message: notSignedInMessage })
      )

      return Identity.of({
        caller: (request) =>
          Effect.gen(function* () {
            const token = request.headers['cf-access-jwt-assertion']
            const parts = token?.split('.') ?? []
            const [encodedHeader, encodedClaims, encodedSignature] = parts

            if (
              parts.length !== 3 ||
              encodedHeader === undefined ||
              encodedClaims === undefined ||
              encodedSignature === undefined
            ) {
              return yield* notSignedIn
            }

            const header = decodeHeader(decodeJson(encodedHeader))
            const signature = decodeBase64Url(encodedSignature)

            if (
              Option.isNone(header) ||
              header.value.alg !== 'RS256' ||
              signature === null
            ) {
              return yield* notSignedIn
            }

            const key = yield* findKey(header.value.kid)

            if (Option.isNone(key)) {
              return yield* notSignedIn
            }

            const isValid = yield* Effect.promise(() =>
              crypto.subtle.verify(
                algorithm,
                key.value,
                signature,
                new TextEncoder().encode(`${encodedHeader}.${encodedClaims}`)
              )
            )
            const claims = decodeClaims(decodeJson(encodedClaims))

            if (!isValid || Option.isNone(claims)) {
              return yield* notSignedIn
            }

            const now = (yield* Effect.clockWith((clock) =>
              clock.currentTimeMillis
            )) / 1000
            const audiences =
              typeof claims.value.aud === 'string'
                ? [claims.value.aud]
                : claims.value.aud

            if (
              claims.value.iss !== `https://${settings.teamDomain}` ||
              !audiences.includes(settings.audience) ||
              claims.value.exp <= now ||
              (claims.value.nbf !== undefined && claims.value.nbf > now)
            ) {
              return yield* notSignedIn
            }

            const email = decodeEmailAddress(
              claims.value.email?.trim().toLowerCase()
            )

            if (Option.isSome(email)) {
              return { _tag: 'Person', email: email.value } satisfies Caller
            }

            if (
              settings.deployClientId !== '' &&
              claims.value.common_name === settings.deployClientId
            ) {
              return { _tag: 'DeployClient' } satisfies Caller
            }

            return yield* notSignedIn
          })
      })
    })
  )

export const IdentityAccess = (
  settings: AccessSettings
): Layer.Layer<Identity> =>
  IdentityAccessWithKeys(settings).pipe(
    Layer.provide(AccessKeysFetch(settings.teamDomain))
  )
