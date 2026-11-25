import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ConfigError } from '@couriercrow/core'
import { Effect } from 'effect'
import { afterAll, beforeAll, expect, test } from 'bun:test'

import { loadConfig } from './load-config'

let directory = ''

// All files exist before the first import, because Bun caches directory
// listings while it resolves modules.
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'courier-crow-config-'))

  await writeFile(
    join(directory, 'valid.ts'),
    `export default {
  app: { hostname: 'mail.acme.dev' },
  domains: { 'acme.dev': { mailboxes: { hello: { people: ['chris'] } } } },
  people: { chris: { email: 'Chris@Example.com', name: 'Chris' } }
}`
  )
  await writeFile(join(directory, 'no-default.ts'), 'export const config = {}')
  await writeFile(
    join(directory, 'invalid.ts'),
    'export default { app: {}, domains: {}, people: {} }'
  )
  await writeFile(join(directory, 'broken.ts'), 'export default {')
})

afterAll(async () => {
  await rm(directory, { force: true, recursive: true })
})

function load(path: string) {
  return Effect.runPromise(loadConfig(path).pipe(Effect.flip))
}

test('loads the default export of a config file', async () => {
  expect(
    await Effect.runPromise(loadConfig(join(directory, 'valid.ts')))
  ).toEqual({
    app: { hostname: 'mail.acme.dev' },
    domains: { 'acme.dev': { mailboxes: { hello: { people: ['chris'] } } } },
    people: { chris: { email: 'chris@example.com', name: 'Chris' } }
  } as never)
})

test('fails when the file is missing', async () => {
  expect(await load(join(directory, 'missing.ts'))).toEqual(
    new ConfigError({
      message: `No mail.config.ts found in ${directory}. Create one that default-exports defineMail({ ... }).`
    })
  )
})

test('fails when there is no default export', async () => {
  expect(await load(join(directory, 'no-default.ts'))).toEqual(
    new ConfigError({
      message:
        'mail.config.ts has no default export. Export the result of defineMail({ ... }) as default.'
    })
  )
})

test('fails with the validation message for an invalid config', async () => {
  expect((await load(join(directory, 'invalid.ts')))._tag).toEqual(
    'ConfigError'
  )
})

test('fails when the file cannot be imported', async () => {
  expect((await load(join(directory, 'broken.ts')))._tag).toEqual(
    'ConfigError'
  )
})
