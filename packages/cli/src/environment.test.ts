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

const tokenInstructions =
  'Create a token in the Cloudflare dashboard under My Profile > API Tokens with these permissions: Account > D1 > Edit, Account > Workers R2 Storage > Edit, Account > Workers Scripts > Edit, Account > Access: Apps and Policies > Edit, Account > Access: Service Tokens > Edit, Account > Access: Organizations, Identity Providers, and Groups > Edit, Zone > Workers Routes > Edit, Zone > DNS > Edit, Zone > Email Routing Rules > Edit, Zone > Email Sending > Edit.'

let directory = ''

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'courier-crow-credentials-'))
  await mkdir(join(directory, '.courier-crow'))
  await writeFile(
    join(directory, '.courier-crow', 'credentials.json'),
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
        `Set CLOUDFLARE_API_TOKEN before running crow. ${tokenInstructions}`
    })
  )
  expect(await message({})).toEqual(
    new MissingEnvironment({
      message:
        `Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID before running crow. ${tokenInstructions}`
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
