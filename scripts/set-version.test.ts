import { cp, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, expect, test } from 'bun:test'

import { publishedPackages, readVersions, setVersion } from './set-version'

const root = resolve(import.meta.dir, '..')
const folders: string[] = []

afterEach(async () => {
  for (const folder of folders.splice(0)) {
    await rm(folder, { force: true, recursive: true })
  }
})

// A copy of the three manifests, so the test never writes to the repository.
async function copyOfManifests(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'courier-crow-version-'))

  folders.push(folder)

  for (const directory of publishedPackages) {
    await cp(join(root, directory, 'package.json'), join(folder, directory, 'package.json'), {
      recursive: true
    })
  }

  await cp(join(root, 'bun.lock'), join(folder, 'bun.lock'))

  return folder
}

// bun install leaves the version of a workspace package in bun.lock as it
// was, and bun pm pack writes that version in place of workspace:*.
async function lockedVersions(root: string): Promise<Record<string, string>> {
  const lock = await readFile(join(root, 'bun.lock'), 'utf8')

  return Object.fromEntries(
    publishedPackages.map((directory) => [
      directory,
      new RegExp(`"${directory}": \\{\\s*"name": "[^"]+",\\s*"version": "([^"]*)"`).exec(lock)?.[1] ??
        'missing'
    ])
  )
}

test('bun.lock has the version of every published package', async () => {
  const [version = ''] = Object.values(await readVersions(root))

  expect(await lockedVersions(root)).toEqual({
    'packages/cli': version,
    'packages/client': version,
    'packages/core': version
  })
})

test('the published packages share one version', async () => {
  const versions = await readVersions(root)

  expect(new Set(Object.values(versions)).size).toEqual(1)
  expect(Object.keys(versions)).toEqual(['couriercrow', '@couriercrow/client', '@couriercrow/core'])
})

test('the changelog has a section for the current version', async () => {
  const [version] = Object.values(await readVersions(root))
  const changelog = await readFile(join(root, 'CHANGELOG.md'), 'utf8')

  // Hand-written sections start with "## 0.1.0", the ones Release Please
  // writes with "## [0.2.0](link)".
  const headings = [`## ${version ?? ''}`, `## [${version ?? ''}]`]

  expect(
    changelog.split('\n').some((line) => headings.some((heading) => line.startsWith(heading)))
  ).toEqual(true)
})

test('sets the version of every published package and keeps the rest of the manifest', async () => {
  const folder = await copyOfManifests()
  const before = JSON.parse(await readFile(join(folder, 'packages/cli/package.json'), 'utf8')) as Record<
    string,
    unknown
  >

  await setVersion(folder, '0.2.0')

  expect(await readVersions(folder)).toEqual({
    '@couriercrow/client': '0.2.0',
    '@couriercrow/core': '0.2.0',
    couriercrow: '0.2.0'
  })
  expect(JSON.parse(await readFile(join(folder, 'packages/cli/package.json'), 'utf8'))).toEqual({
    ...before,
    version: '0.2.0'
  })
  expect(await lockedVersions(folder)).toEqual({
    'packages/cli': '0.2.0',
    'packages/client': '0.2.0',
    'packages/core': '0.2.0'
  })
})

test('refuses a version that is not semver and changes nothing', async () => {
  const folder = await copyOfManifests()
  const before = await readVersions(folder)

  expect(setVersion(folder, 'v1')).rejects.toThrow(
    '"v1" is not a version. Use major.minor.patch, for example 0.2.0.'
  )
  expect(await readVersions(folder)).toEqual(before)
})
