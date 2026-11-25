import { mkdir, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'

import type { MailConfig } from '@couriercrow/core'
import { Effect } from 'effect'

import { DeployFailed } from './cloudflare/first-run'
import { localFolder, resourceName } from './product'

export type Branding = MailConfig['app']['branding']

// What the placeholders in the Worker config are replaced with.
export interface ConfigValues {
  accessAudience: string
  accessTeamDomain: string
  appVersion: string
  // app.authenticationHost; AUTHENTICATION_HOST is empty without it.
  authenticationHost: string | undefined
  branding: Branding
  databaseId: string
  deployClientId: string
  hostname: string
}

// The layout of packages/cli/bundle, built by the bundle script.
export function bundlePaths(bundle: string) {
  return {
    assets: join(bundle, 'web'),
    config: join(bundle, 'wrangler.jsonc'),
    main: join(bundle, 'worker', 'worker.js'),
    migrations: join(bundle, 'migrations'),
    version: join(bundle, 'version.json')
  }
}

// The command the person ran, named in the messages about a missing bundle.
export type BundleCommand = 'deploy' | 'plan'

export function notBuiltMessage(command: BundleCommand): string {
  return `The Courier Crow app has not been built yet. Run bun run build in the Courier Crow repository, then run ${command} again.`
}

// In the repository the bundle sits at packages/cli/bundle, next to the API
// sources. An installed package has no API sources.
export async function isSourceCheckout(bundle: string): Promise<boolean> {
  return Bun.file(
    join(bundle, '..', '..', '..', 'apps', 'api', 'wrangler.jsonc')
  ).exists()
}

function missingPart(
  bundle: string,
  path: string,
  command: BundleCommand
): Effect.Effect<DeployFailed> {
  return Effect.promise(async () =>
    (await isSourceCheckout(bundle))
      ? new DeployFailed({ message: notBuiltMessage(command) })
      : new DeployFailed({
          message: `The couriercrow package is incomplete (missing ${path}). Reinstall it with bun add couriercrow and run ${command} again.`
        })
  )
}

// The files and folders deploy needs from the bundle.
function bundleParts(bundle: string): string[] {
  const paths = bundlePaths(bundle)

  return [paths.config, paths.main, join(paths.assets, 'index.html'), paths.migrations, paths.version]
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)

    return true
  } catch {
    return false
  }
}

// The parts of the bundle that are not there. The package's prepack fails
// on any.
export async function missingBundleParts(bundle: string): Promise<string[]> {
  const parts = bundleParts(bundle)
  const found = await Promise.all(parts.map(exists))

  return parts.filter((_, index) => found[index] !== true)
}

// Fails before anything is written when a part of the bundle is missing.
export function checkBundle(
  bundle: string,
  command: BundleCommand
): Effect.Effect<void, DeployFailed> {
  return Effect.promise(() => missingBundleParts(bundle)).pipe(
    Effect.flatMap((missing) =>
      missing[0] === undefined
        ? Effect.void
        : Effect.flatMap(missingPart(bundle, missing[0], command), Effect.fail)
    )
  )
}

// The build id of the bundle, which the deployed app answers with.
export function readAppVersion(
  bundle: string,
  command: BundleCommand
): Effect.Effect<string, DeployFailed> {
  const path = bundlePaths(bundle).version

  return Effect.tryPromise(async () => {
    const body: unknown = await Bun.file(path).json()

    if (
      typeof body === 'object' &&
      body !== null &&
      'version' in body &&
      typeof body.version === 'string' &&
      body.version !== ''
    ) {
      return body.version
    }

    throw new Error('version.json has no version')
  }).pipe(
    Effect.catch(() =>
      Effect.flatMap(missingPart(bundle, path, command), Effect.fail)
    )
  )
}

// The version the deployed app answers with: the build id of the bundle, and
// a short hash of the branding when there is one. The branding reaches the
// Worker as variables, so a change to it alone deploys the Worker again.
function shortHash(value: string): string {
  return new Bun.CryptoHasher('sha256').update(value).digest('hex').slice(0, 8)
}

const authenticationPrefix = 'auth-'

// The settings of app in mail.config.ts that become Worker variables.
interface AppSettings {
  authenticationHost?: string | undefined
  branding?: Branding
}

// The version deploy writes and compares: the bundle's build id, plus a
// short hash of each setting that is a Worker variable, so a change to one
// alone deploys the Worker again. The branding is the first part, the
// authentication host a part of its own (auth-<hash>), so the plan can tell
// that one changed.
export function appVersionFor(bundleVersion: string, app: AppSettings | undefined): string {
  const name = app?.branding?.name
  const accentColor = app?.branding?.accentColor
  const host = app?.authenticationHost
  const parts = [
    ...(name === undefined && accentColor === undefined
      ? []
      : [shortHash(JSON.stringify({ accentColor: accentColor ?? null, name: name ?? null }))]),
    ...(host === undefined ? [] : [`${authenticationPrefix}${shortHash(host)}`])
  ]

  return parts.length === 0 ? bundleVersion : `${bundleVersion}+${parts.join('.')}`
}

// The authentication host part of a version, if it has one.
export function authenticationPartOf(version: string): string | undefined {
  const build = version.split('+')[1] ?? ''

  return build.split('.').find((part) => part.startsWith(authenticationPrefix))
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {}
}

function asRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(asRecord) : []
}

// Fills the placeholders of the Worker config. Paths in the result are
// relative to `buildDirectory`, because wrangler resolves them from the
// config file.
export function fillConfig(
  template: unknown,
  values: ConfigValues,
  paths: ReturnType<typeof bundlePaths>,
  buildDirectory: string
): Record<string, unknown> {
  const config = asRecord(template)
  const from = (path: string) => relative(buildDirectory, path)
  // The schema path points into the source tree, which is not there.
  const rest = Object.fromEntries(
    Object.entries(config).filter(([key]) => key !== '$schema')
  )

  return {
    ...rest,
    assets: { ...asRecord(config['assets']), directory: from(paths.assets) },
    d1_databases: asRecords(config['d1_databases']).map((database) => ({
      ...database,
      database_id: values.databaseId,
      database_name: resourceName,
      migrations_dir: from(paths.migrations)
    })),
    main: from(paths.main),
    name: resourceName,
    // The uploaded Worker is exactly the file the bundle script built.
    no_bundle: true,
    r2_buckets: asRecords(config['r2_buckets']).map((bucket) => ({
      ...bucket,
      bucket_name: resourceName
    })),
    routes: [{ custom_domain: true, pattern: values.hostname }],
    vars: {
      ...asRecord(config['vars']),
      ACCESS_AUDIENCE: values.accessAudience,
      ACCESS_TEAM_DOMAIN: values.accessTeamDomain,
      APP_HOSTNAME: values.hostname,
      APP_VERSION: values.appVersion,
      AUTHENTICATION_HOST: values.authenticationHost ?? '',
      BRANDING_ACCENT_COLOR: values.branding?.accentColor ?? '',
      BRANDING_NAME: values.branding?.name ?? '',
      DEPLOY_CLIENT_ID: values.deployClientId
    }
  }
}

// Writes the filled config to .courier-crow/build/ next to the config file
// and returns its path. Nothing inside the installed package is changed.
export function writeBuildConfig(
  directory: string,
  bundle: string,
  values: ConfigValues
): Effect.Effect<string, DeployFailed> {
  const buildDirectory = join(directory, localFolder, 'build')
  const path = join(buildDirectory, 'wrangler.json')
  const paths = bundlePaths(bundle)

  return Effect.tryPromise({
    try: async () => {
      const template: unknown = Bun.JSONC.parse(
        await Bun.file(paths.config).text()
      )

      await mkdir(buildDirectory, { recursive: true })
      await Bun.write(
        path,
        `${JSON.stringify(fillConfig(template, values, paths, buildDirectory), null, 2)}\n`
      )

      return path
    },
    catch: (reason) =>
      new DeployFailed({
        message: `Could not prepare the Worker config in ${localFolder}/build: ${
          reason instanceof Error ? reason.message : String(reason)
        }. Reinstall couriercrow and run deploy again.`
      })
  })
}
