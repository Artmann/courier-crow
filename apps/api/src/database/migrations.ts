import { Database } from 'bun:sqlite'

// The D1 migrations in apps/api/migrations. Deploy applies them with
// wrangler d1 migrations apply, in the order of their names, before it
// deploys the Worker. A released migration never changes: every later change
// to the schema is a new file, 000N_<what>.sql, and it must work while the
// previous Worker still runs (add tables and columns; drop or rename only in
// a later release that no longer uses them).

export const migrationsUrl = new URL('../../migrations/', import.meta.url)

// The schema the migrations give, applied in order to an empty database.
export const schemaSnapshotUrl = new URL('./schema.snapshot.sql', import.meta.url)

// The SHA-256 of every released migration. A migration is released once
// anyone may have deployed it.
export const releasedMigrations: Readonly<Record<string, string>> = {
  '0001_initial.sql': '5ee65af90c707a595fe94dcfa59934bc2c7cfda0fd6d7adec5b5b84bed0ba672'
}

export interface Migration {
  name: string
  source: string
}

export async function readMigrations(): Promise<Migration[]> {
  const names = (
    await Array.fromAsync(new Bun.Glob('*.sql').scan({ cwd: migrationsUrl.pathname }))
  ).sort()

  return Promise.all(
    names.map(async (name) => ({
      name,
      source: await Bun.file(new URL(name, migrationsUrl)).text()
    }))
  )
}

export function statementsOf(source: string): string[] {
  return source
    .split('-- statement-breakpoint')
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '')
}

export function releasedMigrationProblem(
  name: string,
  source: string | undefined
): string | undefined {
  const expected = releasedMigrations[name]

  if (expected === undefined) {
    return undefined
  }

  const actual =
    source === undefined ? undefined : new Bun.CryptoHasher('sha256').update(source).digest('hex')

  return actual === expected
    ? undefined
    : `${name} is released and must not change. Add a new migration file.`
}

const namePattern = /^(\d{4})_[a-z0-9_]+\.sql$/

export function migrationNameProblems(names: readonly string[]): string[] {
  const problems: string[] = []
  const numbered: { name: string; number: number }[] = []

  for (const name of names) {
    const match = namePattern.exec(name)

    if (match?.[1] === undefined) {
      problems.push(
        `${name} is not named 000N_<what>.sql. Rename it, for example 0004_add_notes.sql.`
      )
    } else {
      numbered.push({ name, number: Number(match[1]) })
    }
  }

  numbered.sort((left, right) => left.number - right.number)
  numbered.forEach(({ name, number }, index) => {
    if (number !== index + 1) {
      problems.push(
        `${name} should be number ${String(index + 1).padStart(4, '0')}: the migrations are applied in order and none may be missing.`
      )
    }
  })

  return problems
}

// Every table, index, trigger and view, in a fixed order, one per block.
export function schemaAfter(migrations: readonly Migration[]): string {
  const database = new Database(':memory:')

  try {
    for (const migration of migrations) {
      for (const statement of statementsOf(migration.source)) {
        database.run(statement)
      }
    }

    const rows = database
      .query<{ sql: string }, []>(
        'SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name'
      )
      .all()

    return `${rows.map((row) => `${row.sql};`).join('\n\n')}\n`
  } finally {
    database.close()
  }
}
