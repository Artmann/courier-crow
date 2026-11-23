import { Effect, Option, Schema } from 'effect'

import type { CloudflareShape } from './cloudflare-client'
import { accountError, segment } from './cloudflare-live-api'
import type { LiveApi } from './cloudflare-live-api'
import { accountPermissions } from '../permissions'

const databaseItem = Schema.Struct({ name: Schema.String, uuid: Schema.String })
const bucketItem = Schema.Struct({ name: Schema.String })

export function accountMethods(
  api: LiveApi
): Pick<
  CloudflareShape,
  | 'createBucket'
  | 'createDatabase'
  | 'findBucket'
  | 'findDatabase'
  | 'workerExists'
> {
  const databasesError = accountError(
    'D1 databases',
    accountPermissions.databases
  )
  const bucketsError = accountError('R2 buckets', accountPermissions.buckets)

  return {
    // POST /accounts/:account/r2/buckets
    createBucket: (name) =>
      api
        .write('POST', `${api.account}/r2/buckets`, { name }, Schema.Unknown)
        .pipe(Effect.asVoid, Effect.mapError(bucketsError)),

    // POST /accounts/:account/d1/database
    createDatabase: (name) =>
      api
        .write(
          'POST',
          `${api.account}/d1/database`,
          { name },
          Schema.Struct({ uuid: Schema.String })
        )
        .pipe(
          Effect.map((created) => created.uuid),
          Effect.mapError(databasesError)
        ),

    // GET /accounts/:account/r2/buckets/:name, 404 when there is none. The
    // name is exact by the path.
    findBucket: (name) =>
      api.get(`${api.account}/r2/buckets/${segment(name)}`, bucketItem).pipe(
        Effect.map(() => true),
        Effect.catch((error) =>
          error.kind === 'notFound' ? Effect.succeed(false) : Effect.fail(error)
        ),
        Effect.mapError(bucketsError)
      ),

    // GET /accounts/:account/d1/database?name=<name>, all pages, exact name
    findDatabase: (name) =>
      api
        .getAll(
          `${api.account}/d1/database`,
          databaseItem,
          'D1 databases',
          { name }
        )
        .pipe(
          Effect.map((databases) =>
            Option.fromNullishOr(
              databases.find((candidate) => candidate.name === name)
            ).pipe(Option.map((found) => found.uuid))
          ),
          Effect.mapError(databasesError)
        ),

    // GET /accounts/:account/workers/scripts/:name/settings, 404 when there
    // is no Worker with that name
    workerExists: (name) =>
      api
        .get(
          `${api.account}/workers/scripts/${segment(name)}/settings`,
          Schema.Unknown
        )
        .pipe(
          Effect.map(() => true),
          Effect.catch((error) =>
            error.kind === 'notFound'
              ? Effect.succeed(false)
              : Effect.fail(error)
          ),
          Effect.mapError(accountError('Workers', accountPermissions.workers))
        )
  }
}
