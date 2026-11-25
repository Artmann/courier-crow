import { SqliteClient } from '@effect/sql-sqlite-bun'
import {
  desiredState,
  exampleConfig,
  planChanges,
  validateMailConfig
} from '@couriercrow/core'
import { Context, Effect, Layer } from 'effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import * as SqlClientModule from 'effect/sql/SqlClient'
import { SqlClient } from 'effect/sql/SqlClient'
import type { Connection } from 'effect/sql/SqlConnection'
import type { SqlError } from 'effect/sql/SqlError'
import { makeCompilerSqlite } from 'effect/sql/Statement'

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

// Counts the statements that reach the database through the SQL client. On
// D1 every statement is one query, and D1 limits the queries of one Worker
// invocation, so the tests of the bulk paths count them.
export class StatementCounter extends Context.Service<
  StatementCounter,
  {
    // Counts one statement. Gives the statements to run just before it.
    readonly add: () => readonly string[]
    readonly count: Effect.Effect<number>
    readonly reset: Effect.Effect<void>
    // Runs these statements just before the nth statement from now (1 is
    // the next one), as if another request wrote in between. They are not
    // counted.
    readonly runBefore: (
      statement: number,
      statements: readonly string[]
    ) => Effect.Effect<void>
  }
>()('StatementCounter') {}

export function runBeforeStatement(statement: number, statements: readonly string[]) {
  return StatementCounter.use((counter) => counter.runBefore(statement, statements))
}

// For a count across calls that are not one effect, such as an HTTP request.
export const resetStatementCount = StatementCounter.use((counter) => counter.reset)
export const statementCount = StatementCounter.use((counter) => counter.count)

// The statements an effect runs, and what it returns.
export function countStatements<Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>
): Effect.Effect<
  { result: Value; statements: number },
  Failure,
  Requirements | StatementCounter
> {
  return Effect.gen(function* () {
    const counter = yield* StatementCounter

    yield* counter.reset

    const result = yield* effect

    return { result, statements: yield* counter.count }
  })
}

const counter = Layer.sync(StatementCounter, () => {
  const state: {
    pending: { at: number; statements: readonly string[] } | null
    statements: number
  } = { pending: null, statements: 0 }

  return StatementCounter.of({
    add: () => {
      state.statements += 1

      if (state.pending === null || state.pending.at !== state.statements) {
        return []
      }

      const { statements } = state.pending

      state.pending = null

      return statements
    },
    count: Effect.sync(() => state.statements),
    reset: Effect.sync(() => {
      state.statements = 0
    }),
    runBefore: (statement, statements) =>
      Effect.sync(() => {
        state.pending = { at: state.statements + statement, statements }
      })
  })
})

// The same connection, with every statement counted, and the statements of
// runBefore run on it first when their turn comes.
function countedConnection(
  connection: Connection,
  count: () => readonly string[]
): Connection {
  const counted = <Value>(effect: Effect.Effect<Value, SqlError>) =>
    Effect.suspend(() =>
      Effect.andThen(
        Effect.forEach(count(), (statement) => connection.execute(statement, [], undefined), {
          discard: true
        }),
        effect
      )
    )

  return {
    ...connection,
    execute: (sql, params, transformRows) =>
      counted(connection.execute(sql, params, transformRows)),
    executeRaw: (sql, params) => counted(connection.executeRaw(sql, params)),
    executeStream: (sql, params, transformRows) => {
      count()

      return connection.executeStream(sql, params, transformRows)
    },
    executeUnprepared: (sql, params, transformRows) =>
      counted(connection.executeUnprepared(sql, params, transformRows)),
    executeValues: (sql, params) => counted(connection.executeValues(sql, params)),
    executeValuesUnprepared: (sql, params) =>
      counted(connection.executeValuesUnprepared(sql, params))
  }
}

const countedClient = Layer.effect(
  SqlClient,
  Effect.gen(function* () {
    const real = yield* SqlClient
    const statements = yield* StatementCounter

    return yield* SqlClientModule.make({
      acquirer: Effect.map(real.reserve, (connection) =>
        countedConnection(connection, statements.add)
      ),
      compiler: makeCompilerSqlite(),
      driver: real.driver,
      spanAttributes: []
    })
  })
)

// A fresh in-memory database for every layer build, with the schema applied.
// Its SQL client counts the statements it runs (StatementCounter).
export const TestDatabase: Layer.Layer<SqlClient | StatementCounter, SqlError> =
  countedClient.pipe(
    Layer.provide(
      migrate.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ':memory:' })))
    ),
    Layer.provide(Reactivity.layer),
    Layer.provideMerge(counter)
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
