import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect } from 'effect'
import { afterEach, beforeEach, expect, test } from 'bun:test'

import { ensureIgnored, writeCredentials } from './first-run'

let directory = ''

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'mailbox-first-run-'))
})

afterEach(async () => {
  await rm(directory, { force: true, recursive: true })
})

test('creates the .gitignore when it is missing', async () => {
  await Effect.runPromise(ensureIgnored(directory))

  expect(await readFile(join(directory, '.gitignore'), 'utf8')).toEqual(
    '.mailbox/\n'
  )
})

test('adds the line once, after the existing lines', async () => {
  await writeFile(join(directory, '.gitignore'), 'node_modules')
  await Effect.runPromise(ensureIgnored(directory))
  await Effect.runPromise(ensureIgnored(directory))

  expect(await readFile(join(directory, '.gitignore'), 'utf8')).toEqual(
    'node_modules\n.mailbox/\n'
  )
})

test('leaves a .gitignore that has the line alone', async () => {
  await writeFile(join(directory, '.gitignore'), 'dist\n.mailbox\n')
  await Effect.runPromise(ensureIgnored(directory))

  expect(await readFile(join(directory, '.gitignore'), 'utf8')).toEqual(
    'dist\n.mailbox\n'
  )
})

test('writes the credentials with mode 600, also over an open file', async () => {
  const path = join(directory, '.mailbox', 'credentials.json')

  await Effect.runPromise(
    writeCredentials(directory, { clientId: 'id', clientSecret: 'one' })
  )
  await Effect.runPromise(
    writeCredentials(directory, { clientId: 'id', clientSecret: 'two' })
  )

  expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
    clientId: 'id',
    clientSecret: 'two'
  })
  expect((await stat(path)).mode & 0o777).toEqual(0o600)
})
