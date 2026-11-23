import { resolve } from 'node:path'

import { expect, test } from 'bun:test'

import { requiredPermissions } from './permissions'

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
