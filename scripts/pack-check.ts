// bun run pack:check
//
// Packs the three published packages the way publishing would (bun pm pack,
// which runs each prepack, so core and the client build dist/ and the CLI
// builds the app bundle, and writes the real version in place of
// workspace:*), checks what each tarball holds, installs the three
// tarballs into an empty project and uses them there: crow --version, a type
// check of a mail.config.ts and of a client call, and the client loaded by
// Node. In a second project with only the client installed, the client's
// base entry is bundled for the browser without React Email. Nothing is
// published. CI runs it.
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

import { exportConditionProblems, packProblems, readmeProblems } from './pack-rules'
import { publishedPackages, readVersions } from './set-version'

const root = resolve(import.meta.dir, '..')
const tsc = join(root, 'node_modules', '.bin', 'tsc')

interface Packed {
  directory: string
  files: string[]
  manifest: Record<string, unknown>
  path: string
  size: number
}

async function run(
  command: string[],
  directory: string,
  { quiet = false }: { quiet?: boolean } = {}
): Promise<string> {
  const child = Bun.spawn({
    cmd: command,
    cwd: directory,
    stderr: 'pipe',
    stdout: 'pipe'
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text()
  ])

  if (code !== 0) {
    throw new Error(`${command.join(' ')} failed in ${directory}:\n${stdout}${stderr}`)
  }

  if (!quiet && stderr.trim() !== '') {
    console.log(stderr.trim())
  }

  return stdout
}

async function pack(directory: string, destination: string): Promise<Packed> {
  const output = await run(
    ['bun', 'pm', 'pack', '--destination', destination, '--quiet'],
    join(root, directory),
    { quiet: true }
  )
  const path = resolve(destination, basename(output.trim().split('\n').at(-1) ?? ''))
  const files = (await run(['tar', '-tzf', path], root))
    .split('\n')
    .filter((line) => line !== '' && !line.endsWith('/'))
  const manifest: unknown = JSON.parse(await run(['tar', '-xzOf', path, 'package/package.json'], root))

  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    throw new Error(`${basename(path)} has no package.json object.`)
  }

  return {
    directory,
    files,
    manifest: Object.fromEntries(Object.entries(manifest)),
    path,
    size: Bun.file(path).size
  }
}

// workspace:* must become the real version: a published manifest cannot
// point into this repository.
function manifestProblems(packed: Packed, version: string): string[] {
  const name = basename(packed.path)
  const dependencies = packed.manifest['dependencies']
  const entries =
    typeof dependencies === 'object' && dependencies !== null
      ? Object.entries(dependencies).map(([key, value]) => [key, String(value)] as const)
      : []
  const problems = entries
    .filter(([, range]) => range.startsWith('workspace:'))
    .map(([key, range]) => `${name} depends on ${key}@${range}, which only resolves in this repository.`)

  for (const [key, range] of entries.filter(([key]) => key.startsWith('@couriercrow/'))) {
    if (range !== version) {
      problems.push(`${name} depends on ${key}@${range}, not on ${version}.`)
    }
  }

  if (packed.manifest['private'] === true) {
    problems.push(`${name} is private and could not be published.`)
  }

  return problems
}

const sampleConfig = `import { defineMail } from 'couriercrow'

export default defineMail({
  app: { hostname: 'mail.acme.dev' },
  domains: { 'acme.dev': { mailboxes: { hello: { people: ['chris'] } } } },
  people: { chris: { email: 'chris@example.com', name: 'Chris' } }
})
`

const sampleClient = `import { createMailClient, MailClientError } from '@couriercrow/client'
import type { SendResult } from '@couriercrow/client'

declare const environment: Record<string, string | undefined>

const mail = createMailClient({
  clientId: environment['COURIER_CROW_CLIENT_ID'],
  clientSecret: environment['COURIER_CROW_CLIENT_SECRET'],
  url: environment['COURIER_CROW_URL']
})

export async function sendWelcome(to: string): Promise<SendResult | undefined> {
  try {
    return await mail.send({
      from: 'no-reply@acme.dev',
      html: '<p>Welcome</p>',
      idempotencyKey: \`welcome-\${to}\`,
      subject: 'Welcome',
      templateName: 'welcome',
      text: 'Welcome',
      to
    })
  } catch (error) {
    if (error instanceof MailClientError) {
      return undefined
    }

    throw error
  }
}
`

// The config types are real types, not any: a wrong config is refused.
const sampleWrongConfig = `import { defineMail } from 'couriercrow'

// @ts-expect-error app.hostname is a string.
export default defineMail({ app: { hostname: 42 }, domains: {}, people: {} })
`

const sampleTsconfig = {
  compilerOptions: {
    lib: ['ESNext', 'DOM'],
    module: 'Preserve',
    moduleResolution: 'bundler',
    noEmit: true,
    skipLibCheck: true,
    strict: true,
    target: 'ESNext',
    types: []
  },
  include: ['mail.config.ts', 'send.ts', 'wrong.config.ts']
}

// The same project as an older setup reads it: moduleResolution node
// (node10) ignores "exports" and reads the top-level "types" and "main".
// TypeScript 7 no longer has it, so TypeScript 5 checks it. The wrong
// config is left out: Effect, which the config types are built from, has
// no top-level "types", so under node10 they fall back to any.
const nodeTypeScriptVersion = '5.9.3'

const sampleNodeTsconfig = {
  compilerOptions: {
    ...sampleTsconfig.compilerOptions,
    module: 'CommonJS',
    moduleResolution: 'node'
  },
  include: ['mail.config.ts', 'send.ts']
}

async function useInstalled(packed: readonly Packed[], version: string, project: string) {
  const byName = Object.fromEntries(
    packed.map((one) => [String(one.manifest['name']), `file:${one.path}`])
  )

  await writeFile(
    join(project, 'package.json'),
    `${JSON.stringify(
      {
        dependencies: byName,
        devDependencies: { typescript: nodeTypeScriptVersion },
        // The CLI depends on @couriercrow/core@<version>, which is not on
        // npm: this points it at the tarball.
        overrides: { '@couriercrow/core': byName['@couriercrow/core'] },
        private: true,
        type: 'module'
      },
      null,
      2
    )}\n`
  )
  await run(['bun', 'install'], project, { quiet: true })

  // Both names of the command, each its own file in the package.
  for (const command of ['crow', 'couriercrow']) {
    const printed = (
      await run([join(project, 'node_modules', '.bin', command), '--version'], project)
    ).trim()

    if (printed !== version) {
      throw new Error(`${command} --version printed "${printed}", not ${version}.`)
    }

    console.log(`${command} --version: ${printed}`)
  }

  await writeFile(join(project, 'mail.config.ts'), sampleConfig)
  await writeFile(join(project, 'send.ts'), sampleClient)
  await writeFile(join(project, 'wrong.config.ts'), sampleWrongConfig)
  await writeFile(join(project, 'tsconfig.json'), `${JSON.stringify(sampleTsconfig, null, 2)}\n`)
  await run([tsc, '-p', 'tsconfig.json'], project)
  console.log(
    'A mail.config.ts and a client call type-check against the installed packages (moduleResolution bundler).'
  )

  await writeFile(
    join(project, 'tsconfig.node.json'),
    `${JSON.stringify(sampleNodeTsconfig, null, 2)}\n`
  )
  await run([join(project, 'node_modules', '.bin', 'tsc'), '-p', 'tsconfig.node.json'], project)
  console.log(
    `They type-check with moduleResolution node too (TypeScript ${nodeTypeScriptVersion}).`
  )

  await esbuildReadsDist(project)

  const node = Bun.which('node')

  if (node === null) {
    console.log('Node is not installed here, so the client was not loaded with Node.')

    return
  }

  const loaded = (
    await run(
      [
        node,
        '--input-type=module',
        '-e',
        "const client = await import('@couriercrow/client'); console.log(typeof client.createMailClient)"
      ],
      project
    )
  ).trim()

  if (loaded !== 'function') {
    throw new Error(`Node loaded @couriercrow/client without createMailClient (${loaded}).`)
  }

  console.log('Node loads @couriercrow/client.')
}

const bareEntry = `import { createMailClient } from '@couriercrow/client'

export const mail = createMailClient({
  clientId: 'id',
  clientSecret: 'secret',
  url: 'https://mail.acme.dev'
})
`

const esbuildEntry = `import { defineMail } from '@couriercrow/core'
import { seriesLimits } from '@couriercrow/core/mail-rules'
import { createMailClient } from '@couriercrow/client'

export { createMailClient, defineMail, seriesLimits }
`

// esbuild with its default conditions, as an app's bundler would run it,
// reads core and the client from dist/, never from src/. The esbuild that
// wrangler installed is used, so nothing more is downloaded.
async function esbuildReadsDist(project: string) {
  const wrangler = realpathSync(join(project, 'node_modules', 'wrangler'))
  const esbuild = (await import(Bun.resolveSync('esbuild', wrangler))) as {
    build: (options: Record<string, unknown>) => Promise<{ metafile: { inputs: Record<string, unknown> } }>
  }

  await writeFile(join(project, 'esbuild-entry.ts'), esbuildEntry)

  const result = await esbuild.build({
    bundle: true,
    entryPoints: [join(project, 'esbuild-entry.ts')],
    external: ['effect', '@react-email/render', 'react'],
    logLevel: 'silent',
    metafile: true,
    write: false
  })
  const ours = Object.keys(result.metafile.inputs).filter((input) =>
    /@couriercrow[/+]/.test(input)
  )
  const fromSources = ours.filter((input) => /\/src\//.test(input))

  if (ours.length === 0 || fromSources.length > 0) {
    throw new Error(
      `esbuild with its default conditions read ${fromSources.join(', ') || 'none of our packages'} instead of dist/.`
    )
  }

  console.log('esbuild with its default conditions reads @couriercrow/core and @couriercrow/client from dist/.')
}

// An app with only the client installed, without React or React Email, can
// bundle the base entry for the browser.
async function bundleWithoutReactEmail(packed: readonly Packed[], project: string) {
  const tarballOf = (name: string) =>
    `file:${packed.find((one) => one.manifest['name'] === name)?.path ?? ''}`

  await writeFile(
    join(project, 'package.json'),
    `${JSON.stringify(
      {
        dependencies: { '@couriercrow/client': tarballOf('@couriercrow/client') },
        private: true,
        type: 'module'
      },
      null,
      2
    )}\n`
  )
  await run(['bun', 'install'], project, { quiet: true })

  // The client needs nothing but fetch: core's mail rules are inlined in its
  // dist, so neither core nor Effect come with it.
  for (const name of ['@couriercrow/core', '@react-email/render', 'effect', 'react']) {
    if (await Bun.file(join(project, 'node_modules', name, 'package.json')).exists()) {
      throw new Error(`Installing @couriercrow/client alone installed ${name}.`)
    }
  }

  console.log('@couriercrow/client installs without @couriercrow/core, Effect or React.')

  await writeFile(join(project, 'entry.ts'), bareEntry)
  await run(['bun', 'build', '--target', 'browser', '--outdir', 'out', 'entry.ts'], project, {
    quiet: true
  })
  console.log('@couriercrow/client bundles for the browser in an app without React Email.')
}

async function main(): Promise<void> {
  const versions = Object.values(await readVersions(root))
  const version = versions[0] ?? ''

  if (new Set(versions).size !== 1) {
    throw new Error(`The published packages have different versions: ${versions.join(', ')}. Run bun run version:set <version>.`)
  }

  // Packing runs each package's prepack: core and the client build dist/,
  // and the CLI builds the app bundle and fails when a part of it is missing.

  const workspace = await mkdtemp(join(tmpdir(), 'courier-crow-pack-'))

  try {
    const tarballs = join(workspace, 'tarballs')
    const project = join(workspace, 'project')
    const bare = join(workspace, 'bare')

    await mkdir(tarballs)
    await mkdir(project)
    await mkdir(bare)

    // Core first: the client's declarations are built against core's.
    const packed: Packed[] = []

    for (const directory of [...publishedPackages].reverse()) {
      packed.push(await pack(directory, tarballs))
    }

    const problems = packed.flatMap((one) => [
      ...packProblems(basename(one.path), one.size, one.files),
      ...manifestProblems(one, version),
      ...exportConditionProblems(basename(one.path), one.manifest),
      ...(one.manifest['name'] === 'couriercrow' ? readmeProblems(basename(one.path), one.files) : [])
    ])

    for (const one of packed) {
      console.log(
        `${basename(one.path)}: ${(one.size / 1024).toFixed(1)} KB, ${one.files.length} files`
      )
    }

    if (problems.length > 0) {
      throw new Error(problems.join('\n'))
    }

    await useInstalled(packed, version, project)
    await bundleWithoutReactEmail(packed, bare)
    console.log('pack:check passed. Nothing was published.')
  } finally {
    await rm(workspace, { force: true, recursive: true })
  }
}

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
