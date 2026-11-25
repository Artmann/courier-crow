// Builds packages/cli/bundle: everything `crow deploy` needs to put the app
// on Cloudflare. `bun run build` at the repository root runs this script; it
// is the one build of the app.
//
//   bundle/web/          the built web app (Vite output of apps/web)
//   bundle/worker/       the API Worker as one file, worker.js, with everything
//                        it imports already inside (built by wrangler)
//   bundle/migrations/   the D1 migrations of apps/api
//   bundle/wrangler.jsonc  the Worker config with placeholders, which deploy
//                        fills into .courier-crow/build/wrangler.json
//   bundle/version.json  the build id: the CLI version plus a hash of the
//                        Worker, the web app, the migrations and the Worker
//                        config template. Deploy puts
//                        it in the Worker's APP_VERSION variable and compares
//                        it with what the running app answers.
//
// The Worker is bundled here, not at deploy time, so an installed CLI does not
// need the API sources or the workspace packages.
import { cp, mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import packageJson from '../package.json'
import { computeBuildId } from '../src/build-id'

const root = resolve(import.meta.dir, '..', '..', '..')
const api = join(root, 'apps', 'api')
const web = join(root, 'apps', 'web')
const bundle = resolve(import.meta.dir, '..', 'bundle')

async function run(
  directory: string,
  command: string[],
  environment: Record<string, string> = {}
): Promise<void> {
  const child = Bun.spawn({
    cmd: command,
    cwd: directory,
    env: { ...Bun.env, ...environment },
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
// Wrangler's own conditions, with "@couriercrow/source" first: the Worker is
// built from the sources of the workspace packages, which have no build of
// their own.
await run(
  api,
  ['bunx', 'wrangler', 'deploy', '--dry-run', '--outdir', join(bundle, 'worker')],
  { WRANGLER_BUILD_CONDITIONS: '@couriercrow/source,workerd,worker,browser' }
)

// The source map would double the package and shows the sources; it does not
// change what runs.
await rm(join(bundle, 'worker', 'worker.js.map'), { force: true })

await cp(join(web, 'dist'), join(bundle, 'web'), { recursive: true })
await cp(join(api, 'migrations'), join(bundle, 'migrations'), {
  recursive: true
})
await cp(join(api, 'wrangler.jsonc'), join(bundle, 'wrangler.jsonc'))

const version = await computeBuildId(bundle, packageJson.version)

await Bun.write(
  join(bundle, 'version.json'),
  `${JSON.stringify({ version }, null, 2)}\n`
)

console.log(`Built the Courier Crow app ${version} in ${bundle}`)
