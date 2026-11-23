// Builds packages/cli/bundle: everything `mailbox deploy` needs to put the app
// on Cloudflare.
//
//   bundle/web/          the built web app (Vite output of apps/web)
//   bundle/worker/       the API Worker as one file, worker.js, with everything
//                        it imports already inside (built by wrangler)
//   bundle/migrations/   the D1 migrations of apps/api
//   bundle/wrangler.jsonc  the Worker config with placeholders, which deploy
//                        fills into .mailbox/build/wrangler.json
//
// The Worker is bundled here, not at deploy time, so an installed CLI does not
// need the API sources or the workspace packages.
import { cp, mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '..', '..', '..')
const api = join(root, 'apps', 'api')
const web = join(root, 'apps', 'web')
const bundle = resolve(import.meta.dir, '..', 'bundle')

async function run(directory: string, command: string[]): Promise<void> {
  const child = Bun.spawn({
    cmd: command,
    cwd: directory,
    stderr: 'inherit',
    stdout: 'inherit'
  })

  if ((await child.exited) !== 0) {
    throw new Error(`${command.join(' ')} failed in ${directory}`)
  }
}

await rm(bundle, { force: true, recursive: true })
await mkdir(bundle, { recursive: true })

// The Worker config points at ../web/dist, so the web app is built first.
await run(web, ['bun', 'run', 'build'])
await run(api, [
  'bunx',
  'wrangler',
  'deploy',
  '--dry-run',
  '--outdir',
  join(bundle, 'worker')
])

await cp(join(web, 'dist'), join(bundle, 'web'), { recursive: true })
await cp(join(api, 'migrations'), join(bundle, 'migrations'), {
  recursive: true
})
await cp(join(api, 'wrangler.jsonc'), join(bundle, 'wrangler.jsonc'))
