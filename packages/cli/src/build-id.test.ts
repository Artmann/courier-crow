import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'bun:test'

import { computeBuildId } from './build-id'

// A small bundle with a Worker, a web app and one migration.
async function bundle(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'courier-crow-build-id-'))

  await mkdir(join(directory, 'worker'), { recursive: true })
  await mkdir(join(directory, 'web', 'assets'), { recursive: true })
  await mkdir(join(directory, 'migrations'))
  await writeFile(join(directory, 'worker', 'worker.js'), 'export default {}')
  await writeFile(join(directory, 'web', 'index.html'), '<html></html>')
  await writeFile(join(directory, 'web', 'assets', 'app.js'), 'console.log(1)')
  await writeFile(join(directory, 'migrations', '0001_initial.sql'), 'select 1;')
  await writeFile(join(directory, 'wrangler.jsonc'), '{ "name": "courier-crow" }')

  return directory
}

test('the build id is the CLI version plus a short hash', async () => {
  const id = await computeBuildId(await bundle(), '1.2.3')

  expect(/^1\.2\.3-[0-9a-f]{12}$/.test(id)).toEqual(true)
})

test('the same files give the same build id', async () => {
  expect(await computeBuildId(await bundle(), '1.2.3')).toEqual(
    await computeBuildId(await bundle(), '1.2.3')
  )
})

test('a changed worker file changes the build id', async () => {
  const directory = await bundle()
  const before = await computeBuildId(directory, '1.2.3')

  await writeFile(join(directory, 'worker', 'worker.js'), 'export default 1')

  expect(await computeBuildId(directory, '1.2.3')).not.toEqual(before)
})

test('a changed web file or migration changes the build id', async () => {
  const directory = await bundle()
  const first = await computeBuildId(directory, '1.2.3')

  await writeFile(join(directory, 'web', 'assets', 'app.js'), 'console.log(2)')

  const second = await computeBuildId(directory, '1.2.3')

  await writeFile(join(directory, 'migrations', '0002_more.sql'), 'select 2;')

  const third = await computeBuildId(directory, '1.2.3')

  expect([first === second, second === third]).toEqual([false, false])
})

test('a changed Worker config template changes the build id', async () => {
  const directory = await bundle()
  const before = await computeBuildId(directory, '1.2.3')

  await writeFile(
    join(directory, 'wrangler.jsonc'),
    '{ "name": "courier-crow", "triggers": { "crons": ["0 3 * * *"] } }'
  )

  expect(await computeBuildId(directory, '1.2.3')).not.toEqual(before)
})

test('only worker.js, the web files, the migrations and the config count', async () => {
  const directory = await bundle()
  const before = await computeBuildId(directory, '1.2.3')

  // Wrangler writes the build time into the README next to worker.js.
  await writeFile(join(directory, 'version.json'), '{"version":"x"}')
  await writeFile(join(directory, 'worker', 'README.md'), 'built at 12:00')
  await writeFile(join(directory, 'worker', 'worker.js.map'), '{}')

  expect(await computeBuildId(directory, '1.2.3')).toEqual(before)
})
