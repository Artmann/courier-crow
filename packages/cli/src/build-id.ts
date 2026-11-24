import { join } from 'node:path'

// What the build id covers: the Worker, every file of the web app, every
// migration and the Worker config template (its bindings, variables and
// triggers change what runs). Wrangler's README next to worker.js carries the
// build time and the source map does not change what runs, so neither counts.
const parts = [
  { directory: 'worker', pattern: 'worker.js' },
  { directory: 'web', pattern: '**/*' },
  { directory: 'migrations', pattern: '**/*' },
  { directory: '.', pattern: 'wrangler.jsonc' }
]

// The build id of a bundle: the CLI version plus a short hash of what is
// deployed. Deploy compares it with what the running app answers, so a
// changed Worker is deployed even when no version was bumped.
export async function computeBuildId(
  bundle: string,
  cliVersion: string
): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256')

  for (const part of parts) {
    const directory = join(bundle, part.directory)
    const files = (
      await Array.fromAsync(
        new Bun.Glob(part.pattern).scan({ cwd: directory, onlyFiles: true })
      )
    ).sort()

    for (const file of files) {
      hasher.update(`${part.directory}/${file}\0`)
      hasher.update(await Bun.file(join(directory, file)).bytes())
      hasher.update('\0')
    }
  }

  return `${cliVersion}-${hasher.digest('hex').slice(0, 12)}`
}
