import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect } from 'effect'
import { afterEach, beforeEach, expect, test } from 'bun:test'

import { DeployFailed, ensureIgnored, writeCredentials } from './first-run'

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

test('creates .mailbox with mode 700 and the file with mode 600 under any umask', async () => {
  const before = process.umask(0)

  try {
    await Effect.runPromise(
      writeCredentials(directory, { clientId: 'id', clientSecret: 'one' })
    )
  } finally {
    process.umask(before)
  }

  expect((await stat(join(directory, '.mailbox'))).mode & 0o777).toEqual(0o700)
  expect(
    (await stat(join(directory, '.mailbox', 'credentials.json'))).mode & 0o777
  ).toEqual(0o600)
})

test('removes temp files that a crashed run left behind', async () => {
  const folder = join(directory, '.mailbox')

  await mkdir(folder)
  await writeFile(join(folder, 'credentials.json.abc.tmp'), 'secret')
  await writeFile(join(folder, 'other.txt'), 'keep')
  await Effect.runPromise(
    writeCredentials(directory, { clientId: 'id', clientSecret: 'one' })
  )

  expect((await readdir(folder)).sort()).toEqual(['credentials.json', 'other.txt'])
})

test('tightens an existing .mailbox folder to mode 700', async () => {
  const folder = join(directory, '.mailbox')

  await mkdir(folder, { mode: 0o755 })
  await chmod(folder, 0o755)
  await Effect.runPromise(
    writeCredentials(directory, { clientId: 'id', clientSecret: 'one' })
  )

  expect((await stat(folder)).mode & 0o777).toEqual(0o700)
})

test('leaves no temp file behind and keeps the old file when the write fails', async () => {
  const folder = join(directory, '.mailbox')
  const path = join(folder, 'credentials.json')

  await Effect.runPromise(
    writeCredentials(directory, { clientId: 'id', clientSecret: 'old' })
  )
  // A folder nobody can write into: creating the temp file fails.
  await chmod(folder, 0o500)

  const error = await Effect.runPromise(
    writeCredentials(directory, { clientId: 'id', clientSecret: 'new' }).pipe(
      Effect.flip
    )
  )

  await chmod(folder, 0o700)

  expect(error).toBeInstanceOf(DeployFailed)
  expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
    clientId: 'id',
    clientSecret: 'old'
  })
  expect(await readdir(folder)).toEqual(['credentials.json'])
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
