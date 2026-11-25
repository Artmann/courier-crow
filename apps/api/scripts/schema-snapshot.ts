// bun run schema:snapshot
//
// Writes the schema the migrations give, applied in order to an empty
// database, to src/database/schema.snapshot.sql. Run it after adding a
// migration on purpose, and commit the result with the migration.
import { readMigrations, schemaAfter, schemaSnapshotUrl } from '../src/database/migrations'

await Bun.write(schemaSnapshotUrl, schemaAfter(await readMigrations()))

console.log(`Wrote ${schemaSnapshotUrl.pathname}`)
