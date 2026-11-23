import { mkdir, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'

import { Effect } from 'effect'

import { DeployFailed, resourceName } from './cloudflare/first-run'

// What the placeholders in the Worker config are replaced with.
export interface ConfigValues {
  accessAudience: string
  accessTeamDomain: string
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
    migrations: join(bundle, 'migrations')
  }
}

// Fails before anything is written when a part of the bundle is missing.
export function checkBundle(bundle: string): Effect.Effect<void, DeployFailed> {
  const paths = bundlePaths(bundle)

  return Effect.forEach(
    [
      paths.config,
      paths.main,
      join(paths.assets, 'index.html'),
      paths.migrations
    ],
    (path) =>
      Effect.tryPromise({
        try: () => stat(path),
        catch: () =>
          new DeployFailed({
            message: `The mailbox package is incomplete (missing ${path}). Reinstall it and run deploy again.`
          })
      }),
    { discard: true }
  )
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
      AUTHENTICATION_HOST: '',
      DEPLOY_CLIENT_ID: values.deployClientId
    }
  }
}

// Writes the filled config to .mailbox/build/ next to the config file and
// returns its path. Nothing inside the installed package is changed.
export function writeBuildConfig(
  directory: string,
  bundle: string,
  values: ConfigValues
): Effect.Effect<string, DeployFailed> {
  const buildDirectory = join(directory, '.mailbox', 'build')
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
        message: `Could not prepare the Worker config in .mailbox/build: ${
          reason instanceof Error ? reason.message : String(reason)
        }. Reinstall the mailbox CLI and run deploy again.`
      })
  })
}
