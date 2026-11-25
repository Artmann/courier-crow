import { expect, test } from 'bun:test'

import {
  migrationNameProblems,
  readMigrations,
  releasedMigrationProblem,
  releasedMigrations,
  schemaAfter,
  schemaSnapshotUrl
} from './migrations'

test('a released migration has not changed since its release', async () => {
  const migrations = await readMigrations()

  expect(
    Object.keys(releasedMigrations).map((name) =>
      releasedMigrationProblem(name, migrations.find((migration) => migration.name === name)?.source)
    )
  ).toEqual(Object.keys(releasedMigrations).map(() => undefined))
})

test('names a released migration that changed and says what to do', () => {
  expect(releasedMigrationProblem('0001_initial.sql', 'CREATE TABLE changed (id TEXT);')).toEqual(
    '0001_initial.sql is released and must not change. Add a new migration file.'
  )
  expect(releasedMigrationProblem('0001_initial.sql', undefined)).toEqual(
    '0001_initial.sql is released and must not change. Add a new migration file.'
  )
})

test('migrations are numbered from 0001 without a gap', async () => {
  const names = (await readMigrations()).map((migration) => migration.name)

  expect(migrationNameProblems(names)).toEqual([])
  expect(
    migrationNameProblems(['0001_initial.sql', '0003_contacts.sql', '4_bad.sql', '0004-dash.sql'])
  ).toEqual([
    '4_bad.sql is not named 000N_<what>.sql. Rename it, for example 0004_add_notes.sql.',
    '0004-dash.sql is not named 000N_<what>.sql. Rename it, for example 0004_add_notes.sql.',
    '0003_contacts.sql should be number 0002: the migrations are applied in order and none may be missing.'
  ])
})

// A migration that was forgotten, or one that changes more than it says,
// shows here: the schema the migrations give, applied in order to an empty
// database, is committed. After adding a migration on purpose, run
// bun run --cwd apps/api schema:snapshot and commit the result.
test('the migrations, applied in order, give the committed schema', async () => {
  const snapshot = await Bun.file(schemaSnapshotUrl).text()

  expect(schemaAfter(await readMigrations())).toEqual(snapshot)
})
