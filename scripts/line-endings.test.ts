import { resolve } from 'node:path'

import { expect, test } from 'bun:test'

const root = resolve(import.meta.dir, '..')

// The migration freeze test hashes 0001_initial.sql, and the app's build id
// hashes the migrations, the Worker config and what the Worker and the web
// app are built from. Git must check them out with LF everywhere, or a
// Windows checkout would change both hashes.
test('the hashed files are checked out with LF on every platform', () => {
  const files = [
    'apps/api/migrations/0001_initial.sql',
    'apps/api/src/database/schema.snapshot.sql',
    'apps/api/wrangler.jsonc',
    'apps/api/src/worker.ts',
    'apps/web/index.html',
    'packages/core/src/config.ts'
  ]
  const listed = Bun.spawnSync(['git', 'check-attr', 'eol', '--', ...files], { cwd: root })

  expect(listed.stdout.toString().trim().split('\n')).toEqual(
    files.map((file) => `${file}: eol: lf`)
  )
})

test('raw mail fixtures keep their CRLF bytes', () => {
  const fixture = 'apps/api/src/receiving/fixtures/plain.eml'
  const listed = Bun.spawnSync(['git', 'check-attr', 'text', '--', fixture], { cwd: root })

  expect(listed.stdout.toString().trim()).toEqual(`${fixture}: text: unset`)
})
