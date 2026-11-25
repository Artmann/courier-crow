import { Effect } from 'effect'
import { expect, test } from 'bun:test'

import {
  commandTimeoutMilliseconds,
  Wrangler,
  WranglerError,
  wranglerArguments,
  wranglerEnvironment,
  wranglerFailedMessage
} from './wrangler'
import { WranglerFake } from './wrangler.fake'

test('runs deploy with an argument array and the config path', () => {
  expect(wranglerArguments('deploy', '/work/.courier-crow/build/wrangler.json')).toEqual([
    'deploy',
    '--config',
    '/work/.courier-crow/build/wrangler.json'
  ])
  expect(
    wranglerArguments('d1 migrations apply', '/work/.courier-crow/build/wrangler.json')
  ).toEqual([
    'd1',
    'migrations',
    'apply',
    'DATABASE',
    '--remote',
    '--config',
    '/work/.courier-crow/build/wrangler.json'
  ])
})

test('passes the token and the account only through the environment', () => {
  const environment = wranglerEnvironment(
    { CLOUDFLARE_API_TOKEN: 'old', PATH: '/usr/bin' },
    { accountId: 'acct', token: 'secret-token' }
  )

  expect(environment).toEqual({
    CLOUDFLARE_ACCOUNT_ID: 'acct',
    CLOUDFLARE_API_TOKEN: 'secret-token',
    PATH: '/usr/bin'
  })
  expect(
    wranglerArguments('deploy', 'config.json').join(' ').includes('secret-token')
  ).toEqual(false)
})

test('gives each command five minutes', () => {
  expect(commandTimeoutMilliseconds).toEqual(300_000)
})

test('says which command failed and where to look', () => {
  expect(wranglerFailedMessage('deploy')).toEqual(
    'wrangler deploy failed. See the output above.'
  )
  expect(wranglerFailedMessage('d1 migrations apply')).toEqual(
    'wrangler d1 migrations apply failed. See the output above.'
  )
})

test('the fake records calls in order and can fail one', async () => {
  const calls: string[] = []
  const failure = new WranglerError({
    message: 'wrangler deploy failed. See the output above.'
  })
  const layer = WranglerFake({ failures: { deploy: failure } }, calls)

  const result = await Effect.runPromise(
    Wrangler.use((wrangler) =>
      Effect.gen(function* () {
        yield* wrangler.applyMigrations('a.json')

        return yield* Effect.flip(wrangler.deploy('a.json'))
      })
    ).pipe(Effect.provide(layer))
  )

  expect(result).toEqual(failure)
  expect(calls).toEqual([
    'wrangler applyMigrations a.json',
    'wrangler deploy a.json'
  ])
})
