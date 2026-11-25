import { expect, test } from 'bun:test'
import { DomainName } from '@couriercrow/core'
import { Cause, Effect, Exit, Fiber, Layer, Logger, Schema } from 'effect'
import { HttpServerRequest } from 'effect/http'
import { TestClock } from 'effect/testing'

import { DirectoryRepository } from '../database/directory-repository'
import { TestDatabase } from '../database/test-database'
import { AccessKeys, AccessKeysUnavailable, IdentityAccessWithKeys } from './access-jwt'
import type { AccessKey } from './access-jwt'
import { Identity } from './identity'

const settings = {
  audience: 'app-audience',
  deployClientId: 'deploy-client.access',
  teamDomain: 'acme.cloudflareaccess.com'
}
const issuer = 'https://acme.cloudflareaccess.com'
const algorithm = { hash: 'SHA-256', name: 'RSASSA-PKCS1-v1_5' }

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}

function encodeJson(value: unknown): string {
  return base64Url(new TextEncoder().encode(JSON.stringify(value)))
}

async function makeKey(kid: string) {
  const pair = await crypto.subtle.generateKey(
    { ...algorithm, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ['sign', 'verify']
  )
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey)

  return {
    privateKey: pair.privateKey,
    publicKey: { e: jwk.e ?? '', kid, kty: 'RSA', n: jwk.n ?? '' } satisfies AccessKey
  }
}

const signing = await makeKey('key-1')
const otherSigning = await makeKey('key-1')
const rotatedSigning = await makeKey('key-2')

const nowInSeconds = Math.floor(Date.now() / 1000)
const validClaims = {
  aud: [settings.audience],
  email: 'chris@example.com',
  exp: nowInSeconds + 600,
  iss: issuer
}

async function sign(
  claims: Record<string, unknown>,
  key: { privateKey: CryptoKey; publicKey: AccessKey } = signing,
  header: Record<string, unknown> = {}
): Promise<string> {
  const data = `${encodeJson({ alg: 'RS256', kid: key.publicKey.kid, ...header })}.${encodeJson(claims)}`
  const signature = await crypto.subtle.sign(
    algorithm,
    key.privateKey,
    new TextEncoder().encode(data)
  )

  return `${data}.${base64Url(new Uint8Array(signature))}`
}

const acme = Schema.decodeUnknownSync(DomainName)('acme.dev')

// A directory with two apps: shop, and clash, whose client id is the deploy
// command's.
const withApps = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* (yield* DirectoryRepository).applyChanges([
      { _tag: 'AddDomain', domain: acme },
      { _tag: 'AddApp', domain: acme, name: 'clash' },
      { _tag: 'AddApp', domain: acme, name: 'shop' },
      { _tag: 'SetAppClient', clientId: settings.deployClientId, name: 'clash' },
      { _tag: 'SetAppClient', clientId: 'shop-client.access', name: 'shop' }
    ])
  })
).pipe(
  Layer.provideMerge(DirectoryRepository.layer),
  Layer.provide(TestDatabase),
  Layer.orDie
)

function identify(
  token: string | null,
  keys: () => readonly AccessKey[] = () => [signing.publicKey]
) {
  const layer = IdentityAccessWithKeys(settings).pipe(
    Layer.provide(withApps),
    Layer.provide(
      Layer.succeed(
        AccessKeys,
        AccessKeys.of({ fetch: () => Effect.succeed(keys()) })
      )
    )
  )
  const request = HttpServerRequest.fromWeb(
    new Request('https://mail.acme.dev/api/me', {
      headers: token === null ? {} : { 'cf-access-jwt-assertion': token }
    })
  )

  return Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* Identity).caller(request)
    }).pipe(
      Effect.provide(layer),
      Effect.scoped,
      Effect.match({
        onFailure: (failure) => ({ _tag: 'Failure', failure }),
        onSuccess: (success) => ({ _tag: 'Success', success })
      })
    )
  )
}

const notSignedIn = {
  _tag: 'Failure',
  failure: expect.objectContaining({ message: 'Sign in to continue.' })
}

test('a valid token of a person gives that person, in lower case', async () => {
  const result = await identify(
    await sign({ ...validClaims, email: 'Chris@Example.com' })
  )

  expect<unknown>(result).toEqual({
    _tag: 'Success',
    success: { _tag: 'Person', email: 'chris@example.com' }
  })
})

test('a string audience is accepted too', async () => {
  const result = await identify(
    await sign({ ...validClaims, aud: settings.audience })
  )

  expect<unknown>(result).toEqual({
    _tag: 'Success',
    success: { _tag: 'Person', email: 'chris@example.com' }
  })
})

test('a request without the header is not signed in', async () => {
  expect<unknown>(await identify(null)).toEqual(notSignedIn)
})

test('garbage in the header is not signed in', async () => {
  expect<unknown>(await identify('not-a-token')).toEqual(notSignedIn)
  expect<unknown>(await identify('a.b.c')).toEqual(notSignedIn)
})

test('a token for another audience is not signed in', async () => {
  const token = await sign({ ...validClaims, aud: ['someone-else'] })

  expect<unknown>(await identify(token)).toEqual(notSignedIn)
})

test('a token from another issuer is not signed in', async () => {
  const token = await sign({ ...validClaims, iss: 'https://evil.example.com' })

  expect<unknown>(await identify(token)).toEqual(notSignedIn)
})

test('an expired token is not signed in', async () => {
  const token = await sign({ ...validClaims, exp: nowInSeconds - 10 })

  expect<unknown>(await identify(token)).toEqual(notSignedIn)
})

test('a token that is not valid yet is not signed in', async () => {
  const token = await sign({ ...validClaims, nbf: nowInSeconds + 300 })

  expect<unknown>(await identify(token)).toEqual(notSignedIn)
})

test('a token signed with another key is not signed in', async () => {
  const token = await sign(validClaims, otherSigning)

  expect<unknown>(await identify(token)).toEqual(notSignedIn)
})

test('a token with changed claims is not signed in', async () => {
  const token = await sign(validClaims)
  const [header, , signature] = token.split('.')
  const forged = `${header}.${encodeJson({ ...validClaims, email: 'sam@example.com' })}.${signature}`

  expect<unknown>(await identify(forged)).toEqual(notSignedIn)
})

test('a token that is not RS256 is not signed in', async () => {
  const token = await sign(validClaims, signing, { alg: 'none' })

  expect<unknown>(await identify(token)).toEqual(notSignedIn)
})

test('the service token of the deploy command is the deploy client', async () => {
  const token = await sign({
    aud: [settings.audience],
    common_name: settings.deployClientId,
    exp: nowInSeconds + 600,
    iss: issuer
  })

  expect<unknown>(await identify(token)).toEqual({
    _tag: 'Success',
    success: { _tag: 'DeployClient' }
  })
})

test('the service token of an app is that sending app', async () => {
  const token = await sign({
    aud: [settings.audience],
    common_name: 'shop-client.access',
    exp: nowInSeconds + 600,
    iss: issuer
  })

  expect<unknown>(await identify(token)).toEqual({
    _tag: 'Success',
    success: { _tag: 'SendingApp', name: 'shop' }
  })
})

test('a service token with an empty email claim is still that service token', async () => {
  const claims = (common_name: string, email: string) => ({
    aud: [settings.audience],
    common_name,
    email,
    exp: nowInSeconds + 600,
    iss: issuer
  })

  expect<unknown>([
    await identify(await sign(claims('shop-client.access', ''))),
    await identify(await sign(claims(settings.deployClientId, '  ')))
  ]).toEqual([
    { _tag: 'Success', success: { _tag: 'SendingApp', name: 'shop' } },
    { _tag: 'Success', success: { _tag: 'DeployClient' } }
  ])
})

test('the deploy client id wins over an app with the same client id', async () => {
  const token = await sign({
    aud: [settings.audience],
    common_name: settings.deployClientId,
    exp: nowInSeconds + 600,
    iss: issuer
  })

  expect<unknown>(await identify(token)).toEqual({
    _tag: 'Success',
    success: { _tag: 'DeployClient' }
  })
})

test('the service token of a client that is neither deploy nor an app is an unknown client', async () => {
  const token = await sign({
    aud: [settings.audience],
    common_name: 'someone-else.access',
    exp: nowInSeconds + 600,
    iss: issuer
  })

  expect<unknown>(await identify(token)).toEqual({
    _tag: 'Success',
    success: { _tag: 'UnknownClient' }
  })
})

test('a token naming a new key id makes the keys load again, once', async () => {
  let loads = 0
  const token = await sign(validClaims, rotatedSigning)
  const result = await identify(token, () => {
    loads += 1

    return loads === 1 ? [signing.publicKey] : [rotatedSigning.publicKey]
  })

  expect<unknown>(result).toEqual({
    _tag: 'Success',
    success: { _tag: 'Person', email: 'chris@example.com' }
  })
  expect(loads).toEqual(2)
})

test('an unknown key id after the second load is not signed in', async () => {
  let loads = 0
  const token = await sign(validClaims, rotatedSigning)
  const result = await identify(token, () => {
    loads += 1

    return [signing.publicKey]
  })

  expect<unknown>(result).toEqual(notSignedIn)
  expect(loads).toEqual(2)
})

test('keys are loaded once for many requests', async () => {
  let loads = 0
  const layer = IdentityAccessWithKeys(settings).pipe(
    Layer.provide(withApps),
    Layer.provide(
      Layer.succeed(
        AccessKeys,
        AccessKeys.of({
          fetch: () =>
            Effect.sync(() => {
              loads += 1

              return [signing.publicKey]
            })
        })
      )
    )
  )
  const token = await sign(validClaims)
  const request = HttpServerRequest.fromWeb(
    new Request('https://mail.acme.dev/api/me', {
      headers: { 'cf-access-jwt-assertion': token }
    })
  )

  await Effect.runPromise(
    Effect.gen(function* () {
      const identity = yield* Identity

      yield* identity.caller(request)
      yield* identity.caller(request)
      yield* identity.caller(request)
    }).pipe(Effect.provide(layer), Effect.scoped)
  )

  expect(loads).toEqual(1)
})

test('at most ten keys are kept', async () => {
  const many = await Promise.all(
    Array.from({ length: 11 }, (unused, index) => makeKey(`many-${index}`))
  )
  const tenth = await sign(validClaims, many[9])
  const eleventh = await sign(validClaims, many[10])
  const keys = () => many.map((key) => key.publicKey)

  expect<unknown>(await identify(tenth, keys)).toEqual({
    _tag: 'Success',
    success: { _tag: 'Person', email: 'chris@example.com' }
  })
  expect<unknown>(await identify(eleventh, keys)).toEqual(notSignedIn)
})

test('keys that cannot be loaded end as a failure of ours, not as not signed in', async () => {
  const layer = IdentityAccessWithKeys(settings).pipe(
    Layer.provide(withApps),
    Layer.provide(
      Layer.succeed(
        AccessKeys,
        AccessKeys.of({
          fetch: () =>
            Effect.fail(new AccessKeysUnavailable({ message: 'down' }))
        })
      )
    )
  )
  const request = HttpServerRequest.fromWeb(
    new Request('https://mail.acme.dev/api/me', {
      headers: { 'cf-access-jwt-assertion': await sign(validClaims) }
    })
  )

  const logs: unknown[] = []
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      return yield* (yield* Identity).caller(request)
    }).pipe(
      Effect.provide(layer),
      Effect.scoped,
      Effect.provide(Logger.layer([Logger.make((options) => logs.push(options.message))]))
    )
  )

  expect<unknown>(Exit.isFailure(exit) && Cause.squash(exit.cause)).toEqual(
    new AccessKeysUnavailable({ message: 'down' })
  )
  // The identity does not log this one: it is a defect, so the API that
  // answers with the 500 logs it, once.
  expect(logs).toEqual([])
})

test('a token with HS256 is not signed in', async () => {
  const token = await sign(validClaims, signing, { alg: 'HS256' })

  expect<unknown>(await identify(token)).toEqual(notSignedIn)
})

test('a token without a key id is not signed in', async () => {
  const data = `${encodeJson({ alg: 'RS256' })}.${encodeJson(validClaims)}`
  const signature = await crypto.subtle.sign(
    algorithm,
    signing.privateKey,
    new TextEncoder().encode(data)
  )
  const token = `${data}.${base64Url(new Uint8Array(signature))}`

  expect<unknown>(await identify(token)).toEqual(notSignedIn)
})

test('an email claim that is not an address is not signed in, even with the deploy client id', async () => {
  const token = await sign({
    ...validClaims,
    common_name: settings.deployClientId,
    email: 'not an address'
  })
  const onlyEmail = await sign({ ...validClaims, email: 'not an address' })

  expect<unknown>(await identify(token)).toEqual(notSignedIn)
  expect<unknown>(await identify(onlyEmail)).toEqual(notSignedIn)
})

test('a token with both an email and a client id is not signed in', async () => {
  const token = await sign({
    ...validClaims,
    common_name: settings.deployClientId
  })

  expect<unknown>(await identify(token)).toEqual(notSignedIn)
})

// Several requests against one identity, on a clock the test moves.
function session(fetch: () => Effect.Effect<readonly AccessKey[], AccessKeysUnavailable>) {
  const layer = IdentityAccessWithKeys(settings).pipe(
    Layer.provide(withApps),
    Layer.provide(
      Layer.succeed(AccessKeys, AccessKeys.of({ fetch }))
    )
  )

  return <Value>(
    steps: (
      who: (token: string) => Effect.Effect<unknown>
    ) => Effect.Effect<Value, never, TestClock.TestClock>
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const identity = yield* Identity

        return yield* steps((token) =>
          identity
            .caller(
              HttpServerRequest.fromWeb(
                new Request('https://mail.acme.dev/api/me', {
                  headers: { 'cf-access-jwt-assertion': token }
                })
              )
            )
            .pipe(
              Effect.match({
                onFailure: (failure) => ({ _tag: 'Failure', failure }),
                onSuccess: (success) => ({ _tag: 'Success', success })
              })
            )
        )
      }).pipe(
        Effect.provide(layer),
        Effect.scoped,
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([]))
      )
    )
}

const person = {
  _tag: 'Success',
  success: { _tag: 'Person', email: 'chris@example.com' }
}

test('unknown key ids make one refetch per minute, not one per request', async () => {
  let loads = 0
  const unknown = await sign(validClaims, rotatedSigning)
  const run = session(() => {
    loads += 1

    return Effect.succeed(
      loads < 3 ? [signing.publicKey] : [rotatedSigning.publicKey]
    )
  })

  const results = await run((who) =>
    Effect.gen(function* () {
      const first = yield* who(unknown)
      const second = yield* who(unknown)
      const loadsInsideTheWindow = loads

      yield* TestClock.adjust('61 seconds')

      const third = yield* who(unknown)

      return { first, loadsInsideTheWindow, second, third }
    })
  )

  expect<unknown>(results).toEqual({
    first: notSignedIn,
    loadsInsideTheWindow: 2,
    second: notSignedIn,
    third: person
  })
  expect(loads).toEqual(3)
})

test('a request with a known key is not held up by a slow refetch', async () => {
  let loads = 0
  const known = await sign(validClaims)
  const unknown = await sign(validClaims, rotatedSigning)
  const run = session(() => {
    loads += 1

    // The refetch takes 5 seconds of the test clock.
    return loads === 1
      ? Effect.succeed([signing.publicKey])
      : Effect.sleep('5 seconds').pipe(Effect.as([signing.publicKey]))
  })

  const results = await run((who) =>
    Effect.gen(function* () {
      const first = yield* who(known)
      const slow = yield* Effect.forkChild(who(unknown))

      yield* Effect.yieldNow

      // Real time, not the test clock: a request that waits for the lock
      // never finishes while the test clock stands still.
      const fast = yield* Effect.raceFirst(
        who(known),
        Effect.promise(() => Bun.sleep(1000)).pipe(Effect.as('held up'))
      )

      yield* TestClock.adjust('5 seconds')

      return { fast, first, slow: yield* Fiber.join(slow) }
    })
  )

  expect<unknown>(results).toEqual({
    fast: person,
    first: person,
    slow: notSignedIn
  })
  expect(loads).toEqual(2)
})

test('a failed refetch keeps the keys that worked', async () => {
  let loads = 0
  const known = await sign(validClaims)
  const unknown = await sign(validClaims, rotatedSigning)
  const run = session(() => {
    loads += 1

    return loads === 1
      ? Effect.succeed([signing.publicKey])
      : Effect.fail(new AccessKeysUnavailable({ message: 'down' }))
  })

  const results = await run((who) =>
    Effect.gen(function* () {
      const before = yield* who(known)
      const refused = yield* who(unknown)
      const after = yield* who(known)

      return { after, before, refused }
    })
  )

  expect<unknown>(results).toEqual({
    after: person,
    before: person,
    refused: notSignedIn
  })
  expect(loads).toEqual(2)
})
