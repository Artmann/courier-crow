import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'bun:test'
import { Effect } from 'effect'

import {
  bundlePaths,
  checkBundle,
  fillConfig,
  readAppVersion
} from './build-config'
import { DeployFailed } from './cloudflare/first-run'

const template = {
  $schema: 'node_modules/wrangler/config-schema.json',
  assets: { binding: 'ASSETS', directory: '../web/dist' },
  compatibility_date: '2026-11-19',
  d1_databases: [
    {
      binding: 'DATABASE',
      database_id: '00000000-0000-0000-0000-000000000000',
      database_name: 'mailbox',
      migrations_dir: 'migrations'
    }
  ],
  main: 'src/worker.ts',
  name: 'mailbox',
  r2_buckets: [{ binding: 'MAIL_STORE', bucket_name: 'mailbox-mail' }],
  preview_urls: false,
  routes: [{ custom_domain: true, pattern: 'mail.placeholder.invalid' }],
  workers_dev: false,
  vars: { ACCESS_AUDIENCE: '', AUTHENTICATION_HOST: 'x', DEPLOY_CLIENT_ID: '' }
}

test('fills the placeholders and points the paths into the bundle', () => {
  expect(
    fillConfig(
      template,
      {
        accessAudience: 'aud',
        accessTeamDomain: 'team.cloudflareaccess.com',
        appVersion: '0.0.0-0123456789ab',
        databaseId: 'db-1',
        deployClientId: 'client',
        hostname: 'mail.acme.dev'
      },
      bundlePaths('/pkg/bundle'),
      '/work/.mailbox/build'
    )
  ).toEqual({
    assets: { binding: 'ASSETS', directory: '../../../pkg/bundle/web' },
    compatibility_date: '2026-11-19',
    d1_databases: [
      {
        binding: 'DATABASE',
        database_id: 'db-1',
        database_name: 'mailbox',
        migrations_dir: '../../../pkg/bundle/migrations'
      }
    ],
    main: '../../../pkg/bundle/worker/worker.js',
    name: 'mailbox',
    // The uploaded Worker is exactly the built file.
    no_bundle: true,
    preview_urls: false,
    r2_buckets: [{ binding: 'MAIL_STORE', bucket_name: 'mailbox' }],
    routes: [{ custom_domain: true, pattern: 'mail.acme.dev' }],
    workers_dev: false,
    vars: {
      ACCESS_AUDIENCE: 'aud',
      ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
      APP_HOSTNAME: 'mail.acme.dev',
      APP_VERSION: '0.0.0-0123456789ab',
      // The template's value is kept, so it can be set without a code change.
      AUTHENTICATION_HOST: 'x',
      DEPLOY_CLIENT_ID: 'client'
    }
  })
})

// A folder laid out like the repository, with an empty bundle folder.
async function sourceCheckout(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mailbox-source-'))

  await mkdir(join(root, 'apps', 'api'), { recursive: true })
  await writeFile(join(root, 'apps', 'api', 'wrangler.jsonc'), '{}')
  await mkdir(join(root, 'packages', 'cli', 'bundle'), { recursive: true })

  return join(root, 'packages', 'cli', 'bundle')
}

test('a missing bundle in a source checkout asks for a build', async () => {
  const bundle = await sourceCheckout()

  expect(
    await Effect.runPromise(Effect.flip(checkBundle(bundle, 'deploy')))
  ).toEqual(
    new DeployFailed({
      message:
        'The mailbox app has not been built yet. Run bun run build in the mailbox repository, then run deploy again.'
    })
  )
  expect(
    await Effect.runPromise(Effect.flip(readAppVersion(bundle, 'plan')))
  ).toEqual(
    new DeployFailed({
      message:
        'The mailbox app has not been built yet. Run bun run build in the mailbox repository, then run plan again.'
    })
  )
})

test('a missing bundle in an installed package asks for a reinstall', async () => {
  const bundle = join(await mkdtemp(join(tmpdir(), 'mailbox-installed-')), 'bundle')

  expect(
    await Effect.runPromise(Effect.flip(readAppVersion(bundle, 'plan')))
  ).toEqual(
    new DeployFailed({
      message: `The mailbox package is incomplete (missing ${join(bundle, 'version.json')}). Reinstall it and run plan again.`
    })
  )
})

test('reads the app version from the bundle', async () => {
  const bundle = await sourceCheckout()

  await writeFile(
    join(bundle, 'version.json'),
    JSON.stringify({ version: '0.0.0-0123456789ab' })
  )

  expect(await Effect.runPromise(readAppVersion(bundle, 'plan'))).toEqual(
    '0.0.0-0123456789ab'
  )
})
