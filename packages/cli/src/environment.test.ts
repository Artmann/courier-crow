import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect, Option } from 'effect'
import { afterAll, beforeAll, expect, test } from 'bun:test'

import {
  MissingEnvironment,
  readCloudflareSettings,
  readCredentials,
  readCredentialsSync
} from './environment'
import { MailboxApiError } from './mailbox-api'

const tokenInstructions =
  'Create a token in the Cloudflare dashboard under My Profile > API Tokens with these permissions: Account > D1 > Edit, Account > Workers R2 Storage > Edit, Account > Workers Scripts > Edit, Account > Access: Apps and Policies > Edit, Account > Access: Service Tokens > Edit, Account > Access: Organizations, Identity Providers, and Groups > Edit, Zone > Workers Routes > Edit, Zone > DNS > Edit, Zone > Email Routing Rules > Edit, Zone > Email Sending > Edit. This link opens the form with most of them chosen: https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22d1%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_r2%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22access%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22access_acct%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_routes%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22edit%22%7D%5D&accountId=%2A&zoneId=all&name=courier-crow The link preselects seven permissions. Add these three by hand before creating the token: Access: Service Tokens (Edit), Email Routing Rules (Edit), Email Sending (Edit).'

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

test('deploy credentials from the environment win over the file', async () => {
  const environment = {
    COURIER_CROW_DEPLOY_CLIENT_ID: 'id.ci',
    COURIER_CROW_DEPLOY_CLIENT_SECRET: 'secret-ci'
  }

  expect([
    await Effect.runPromise(readCredentials(directory, environment)),
    readCredentialsSync(directory, environment),
    await Effect.runPromise(readCredentials(directory, {})),
    readCredentialsSync(directory, {})
  ]).toEqual([
    Option.some({ clientId: 'id.ci', clientSecret: 'secret-ci' }),
    Option.some({ clientId: 'id.ci', clientSecret: 'secret-ci' }),
    Option.some({ clientId: 'id', clientSecret: 'secret' }),
    Option.some({ clientId: 'id', clientSecret: 'secret' })
  ])
})

test('one of the two deploy variables alone is refused', async () => {
  expect(
    await Effect.runPromise(
      readCredentials(directory, { COURIER_CROW_DEPLOY_CLIENT_ID: 'id.ci' }).pipe(Effect.flip)
    )
  ).toEqual(
    new MailboxApiError({
      message:
        'Set both COURIER_CROW_DEPLOY_CLIENT_ID and COURIER_CROW_DEPLOY_CLIENT_SECRET, or neither: COURIER_CROW_DEPLOY_CLIENT_SECRET is missing.'
    })
  )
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
