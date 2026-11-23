import { expect, test } from 'bun:test'

import { bundlePaths, fillConfig } from './build-config'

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
  routes: [{ custom_domain: true, pattern: 'mail.placeholder.invalid' }],
  vars: { ACCESS_AUDIENCE: '', AUTHENTICATION_HOST: 'x', DEPLOY_CLIENT_ID: '' }
}

test('fills the placeholders and points the paths into the bundle', () => {
  expect(
    fillConfig(
      template,
      {
        accessAudience: 'aud',
        accessTeamDomain: 'team.cloudflareaccess.com',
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
    r2_buckets: [{ binding: 'MAIL_STORE', bucket_name: 'mailbox' }],
    routes: [{ custom_domain: true, pattern: 'mail.acme.dev' }],
    vars: {
      ACCESS_AUDIENCE: 'aud',
      ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
      AUTHENTICATION_HOST: '',
      DEPLOY_CLIENT_ID: 'client'
    }
  })
})
