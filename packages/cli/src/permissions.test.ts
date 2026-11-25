import { resolve } from 'node:path'

import { expect, test } from 'bun:test'

import { linkCoverage, requiredPermissions, tokenSteps, tokenTemplateUrl } from './permissions'

// Cloudflare's token template link: the documented short keys, type edit,
// every account and zone, the name courier-crow.
test('the token link preselects the permissions that have a documented key', () => {
  const keys = ['d1', 'workers_r2', 'workers_scripts', 'access', 'access_acct', 'workers_routes', 'dns']

  expect(tokenTemplateUrl).toEqual(
    `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodeURIComponent(
      JSON.stringify(keys.map((key) => ({ key, type: 'edit' })))
    )}&accountId=%2A&zoneId=all&name=courier-crow`
  )
})

test('the token steps give the link, name what it cannot carry, and still list every permission', () => {
  expect(tokenSteps).toEqual([
    'Create a Cloudflare API token with this link:',
    tokenTemplateUrl,
    'The link preselects seven permissions. Add these three by hand before creating the token: Access: Service Tokens (Edit), Email Routing Rules (Edit), Email Sending (Edit).',
    'The token needs all ten:',
    ...requiredPermissions.map((permission) => `- ${permission}`),
    'Include your account under Account Resources, and the zones of your domains and of the app hostname (or all zones) under Zone Resources.'
  ])
})

test('the README says what the link cannot carry, in the same words', async () => {
  const readme = await Bun.file(resolve(import.meta.dir, '..', '..', '..', 'README.md')).text()

  expect(readme.includes(linkCoverage)).toEqual(true)
})

// The README lists the token permissions for people to copy. This list is
// the one source, so the README must name every entry of it, one per line.
test('the README lists every permission the CLI needs', async () => {
  const readme = await Bun.file(
    resolve(import.meta.dir, '..', '..', '..', 'README.md')
  ).text()
  const listed = readme
    .split('\n')
    .filter((line) => line.startsWith('- `') && line.includes(' > '))
    .map((line) => line.slice(3, line.indexOf('`', 3)))

  expect([...listed].sort()).toEqual([...requiredPermissions].sort())
})
