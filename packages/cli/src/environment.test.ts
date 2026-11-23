import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect, Option } from 'effect'
import { afterAll, beforeAll, expect, test } from 'bun:test'

import {
  MissingEnvironment,
  readCloudflareSettings,
  readCredentials
} from './environment'

let directory = ''

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'mailbox-credentials-'))
  await mkdir(join(directory, '.mailbox'))
  await writeFile(
    join(directory, '.mailbox', 'credentials.json'),
    JSON.stringify({ clientId: 'id', clientSecret: 'secret' })
  )
})

afterAll(async () => {
  await rm(directory, { force: true, recursive: true })
})

test('reads both variables', async () => {
  expect(
    await Effect.runPromise(
      readCloudflareSettings({
        CLOUDFLARE_ACCOUNT_ID: 'acct',
        CLOUDFLARE_API_TOKEN: 'secret'
      })
    )
  ).toEqual({ accountId: 'acct', token: 'secret' })
})

test('names only the missing variables', async () => {
  const message = (environment: Record<string, string>) =>
    Effect.runPromise(readCloudflareSettings(environment).pipe(Effect.flip))

  expect(await message({ CLOUDFLARE_ACCOUNT_ID: 'acct' })).toEqual(
    new MissingEnvironment({
      message:
        'Set CLOUDFLARE_API_TOKEN before running mailbox. Create a token in the Cloudflare dashboard under My Profile > API Tokens.'
    })
  )
  expect(await message({})).toEqual(
    new MissingEnvironment({
      message:
        'Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID before running mailbox. Create a token in the Cloudflare dashboard under My Profile > API Tokens.'
    })
  )
})

test('reads the Access service token', async () => {
  expect(await Effect.runPromise(readCredentials(directory))).toEqual(
    Option.some({ clientId: 'id', clientSecret: 'secret' })
  )
})

test('treats a missing credentials file as not deployed', async () => {
  expect(
    await Effect.runPromise(readCredentials(join(directory, 'nowhere')))
  ).toEqual(Option.none())
})
