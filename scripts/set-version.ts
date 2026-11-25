// bun run version:set <version>
//
// The three published packages always have one version: the command line,
// the client and core, which the other two depend on.
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export const publishedPackages = ['packages/cli', 'packages/client', 'packages/core'] as const

const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

async function readManifest(root: string, directory: string): Promise<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(await readFile(join(root, directory, 'package.json'), 'utf8'))

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${directory}/package.json is not a JSON object.`)
  }

  return Object.fromEntries(Object.entries(parsed))
}

// The version of each published package, by package name.
export async function readVersions(root: string): Promise<Record<string, string>> {
  const versions: Record<string, string> = {}

  for (const directory of publishedPackages) {
    const manifest = await readManifest(root, directory)

    versions[String(manifest['name'])] = String(manifest['version'])
  }

  return versions
}

export async function setVersion(root: string, version: string): Promise<void> {
  if (!versionPattern.test(version)) {
    throw new Error(`"${version}" is not a version. Use major.minor.patch, for example 0.2.0.`)
  }

  // Every manifest is read before one is written, so a broken one changes
  // nothing.
  const manifests = await Promise.all(
    publishedPackages.map(async (directory) => ({
      directory,
      manifest: await readManifest(root, directory)
    }))
  )

  for (const { directory, manifest } of manifests) {
    await writeFile(
      join(root, directory, 'package.json'),
      `${JSON.stringify({ ...manifest, version }, null, 2)}\n`
    )
  }

  await setLockedVersions(root, version)
}

// bun install keeps the version of a workspace package in bun.lock as it was,
// and bun pm pack writes the version from bun.lock in place of workspace:*.
// So the lockfile gets the new version too.
async function setLockedVersions(root: string, version: string): Promise<void> {
  const path = join(root, 'bun.lock')
  let lock = await readFile(path, 'utf8')

  for (const directory of publishedPackages) {
    const entry = new RegExp(`("${directory}": \\{\\s*"name": "[^"]+",\\s*"version": ")[^"]*(")`)

    if (!entry.test(lock)) {
      throw new Error(`bun.lock has no entry for ${directory}. Run bun install, then set the version again.`)
    }

    lock = lock.replace(entry, `$1${version}$2`)
  }

  await writeFile(path, lock)
}

if (import.meta.main) {
  const version = process.argv[2] ?? ''

  try {
    await setVersion(resolve(import.meta.dir, '..'), version)
    console.log(`The published packages are now at ${version}. Add a section for it to CHANGELOG.md.`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
