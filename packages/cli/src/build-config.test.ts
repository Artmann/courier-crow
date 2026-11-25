import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'bun:test'
import { Effect } from 'effect'

import {
  appVersionFor,
  authenticationPartOf,
  bundlePaths,
  checkBundle,
  fillConfig,
  missingBundleParts,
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
      database_name: 'courier-crow',
      migrations_dir: 'migrations'
    }
  ],
  main: 'src/worker.ts',
  name: 'courier-crow',
  r2_buckets: [{ binding: 'MAIL_STORE', bucket_name: 'placeholder' }],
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
        authenticationHost: 'mx.example.net',
        branding: { accentColor: '#2563eb', name: 'Acme Mail' },
        databaseId: 'db-1',
        deployClientId: 'client',
        hostname: 'mail.acme.dev'
      },
      bundlePaths('/pkg/bundle'),
      '/work/.courier-crow/build'
    )
  ).toEqual({
    assets: { binding: 'ASSETS', directory: '../../../pkg/bundle/web' },
    compatibility_date: '2026-11-19',
    d1_databases: [
      {
        binding: 'DATABASE',
        database_id: 'db-1',
        database_name: 'courier-crow',
        migrations_dir: '../../../pkg/bundle/migrations'
      }
    ],
    main: '../../../pkg/bundle/worker/worker.js',
    name: 'courier-crow',
    // The uploaded Worker is exactly the built file.
    no_bundle: true,
    preview_urls: false,
    r2_buckets: [{ binding: 'MAIL_STORE', bucket_name: 'courier-crow' }],
    routes: [{ custom_domain: true, pattern: 'mail.acme.dev' }],
    workers_dev: false,
    vars: {
      ACCESS_AUDIENCE: 'aud',
      ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
      APP_HOSTNAME: 'mail.acme.dev',
      APP_VERSION: '0.0.0-0123456789ab',
      // app.authenticationHost of the config, not the template's value.
      AUTHENTICATION_HOST: 'mx.example.net',
      BRANDING_ACCENT_COLOR: '#2563eb',
      BRANDING_NAME: 'Acme Mail',
      DEPLOY_CLIENT_ID: 'client'
    }
  })
})

test('without branding the two variables are empty', () => {
  const filled = fillConfig(
    template,
    {
      accessAudience: 'aud',
      accessTeamDomain: 'team.cloudflareaccess.com',
      appVersion: '0.0.0-0123456789ab',
      authenticationHost: undefined,
      branding: undefined,
      databaseId: 'db-1',
      deployClientId: 'client',
      hostname: 'mail.acme.dev'
    },
    bundlePaths('/pkg/bundle'),
    '/work/.courier-crow/build'
  )

  expect(filled['vars']).toEqual({
    ACCESS_AUDIENCE: 'aud',
    ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
    APP_HOSTNAME: 'mail.acme.dev',
    APP_VERSION: '0.0.0-0123456789ab',
    AUTHENTICATION_HOST: '',
    BRANDING_ACCENT_COLOR: '',
    BRANDING_NAME: '',
    DEPLOY_CLIENT_ID: 'client'
  })
})

// The branding is in Worker variables, so a change to it must deploy the
// Worker again: it is part of the version deploy compares.
test('the version of the app includes the branding', () => {
  const versions = [
    appVersionFor('0.1.0-abc', undefined),
    appVersionFor('0.1.0-abc', { branding: {} }),
    appVersionFor('0.1.0-abc', { branding: { name: 'Acme Mail' } }),
    appVersionFor('0.1.0-abc', { branding: { accentColor: '#2563eb', name: 'Acme Mail' } })
  ]

  expect(versions.slice(0, 2)).toEqual(['0.1.0-abc', '0.1.0-abc'])
  expect(versions.slice(2).map((version) => /^0\.1\.0-abc\+[0-9a-f]{8}$/.test(version))).toEqual([
    true,
    true
  ])
  expect(new Set(versions).size).toEqual(3)
})

// AUTHENTICATION_HOST is a Worker variable too, and the plan tells from the
// version whether it changed.
test('the version of the app includes the authentication host as its own part', () => {
  const branded = appVersionFor('0.1.0-abc', { branding: { name: 'Acme Mail' } })
  const both = appVersionFor('0.1.0-abc', {
    authenticationHost: 'mx.example.net',
    branding: { name: 'Acme Mail' }
  })

  expect([
    /^0\.1\.0-abc\+auth-[0-9a-f]{8}$/.test(
      appVersionFor('0.1.0-abc', { authenticationHost: 'mx.example.net' })
    ),
    both.startsWith(`${branded}.auth-`),
    authenticationPartOf(both) ===
      authenticationPartOf(appVersionFor('0.1.0-abc', { authenticationHost: 'mx.example.net' })),
    authenticationPartOf(branded)
  ]).toEqual([true, true, true, undefined])
})


// A folder laid out like the repository, with an empty bundle folder.
async function sourceCheckout(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'courier-crow-source-'))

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
        'The Courier Crow app has not been built yet. Run bun run build in the Courier Crow repository, then run deploy again.'
    })
  )
  expect(
    await Effect.runPromise(Effect.flip(readAppVersion(bundle, 'plan')))
  ).toEqual(
    new DeployFailed({
      message:
        'The Courier Crow app has not been built yet. Run bun run build in the Courier Crow repository, then run plan again.'
    })
  )
})

test('a missing bundle in an installed package asks for a reinstall', async () => {
  const bundle = join(await mkdtemp(join(tmpdir(), 'courier-crow-installed-')), 'bundle')

  expect(
    await Effect.runPromise(Effect.flip(readAppVersion(bundle, 'plan')))
  ).toEqual(
    new DeployFailed({
      message: `The couriercrow package is incomplete (missing ${join(bundle, 'version.json')}). Reinstall it with bun add couriercrow and run plan again.`
    })
  )
})

test('lists the parts of the bundle that are missing', async () => {
  const bundle = await mkdtemp(join(tmpdir(), 'courier-crow-parts-'))
  const paths = bundlePaths(bundle)

  expect(await missingBundleParts(bundle)).toEqual([
    paths.config,
    paths.main,
    join(paths.assets, 'index.html'),
    paths.migrations,
    paths.version
  ])

  await mkdir(join(bundle, 'worker'), { recursive: true })
  await mkdir(join(bundle, 'web'))
  await mkdir(join(bundle, 'migrations'))
  await writeFile(paths.config, '{}')
  await writeFile(paths.main, '')
  await writeFile(join(paths.assets, 'index.html'), '')

  expect(await missingBundleParts(bundle)).toEqual([paths.version])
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
