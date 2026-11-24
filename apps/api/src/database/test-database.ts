import { SqliteClient } from '@effect/sql-sqlite-bun'
import {
  desiredState,
  exampleConfig,
  planChanges,
  validateMailConfig
} from '@mailbox/core'
import { Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import type { SqlError } from 'effect/sql/SqlError'

import { DirectoryRepository } from './directory-repository'

const migrationUrl = new URL('../../migrations/0001_initial.sql', import.meta.url)

const migrate = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient
    const source = yield* Effect.promise(() => Bun.file(migrationUrl).text())

    const statements = source
      .split('-- statement-breakpoint')
      .map((statement) => statement.trim())
      .filter((statement) => statement !== '')

    for (const statement of statements) {
      yield* sql.unsafe(statement)
    }
  })
)

// A fresh in-memory database for every layer build, with the schema applied.
export const TestDatabase: Layer.Layer<SqlClient, SqlError> = migrate.pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ':memory:' }))
)

// The example config applied to an empty directory, so every test starts from
// the same state.
export const seedExampleDirectory = Effect.gen(function* () {
  const repository = yield* DirectoryRepository
  const desired = desiredState(yield* validateMailConfig(exampleConfig))

  yield* repository.applyChanges(
    planChanges(desired, {
      apps: [],
      domains: [],
      mailboxes: [],
      people: [],
      seriesProvider: null
    })
  )
})
