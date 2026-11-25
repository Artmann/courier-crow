import type { EmailAddress } from '@couriercrow/core'
import { Clock, Context, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import type { SqlError } from 'effect/sql/SqlError'
import type { Fragment } from 'effect/sql/Statement'

import { timed } from './database-timeout'
import { storedAddress } from './stored-address'
import type { DatabaseTimeout } from './database-timeout'

// Saved pieces of text of a mailbox. Each write is one statement. A name is
// unique in its mailbox by its key (snippetNameKey), which the constraint
// and the comparisons use. Every public method fails with DatabaseTimeout
// after 10 seconds.

type Failure = DatabaseTimeout | SqlError

// How names are compared: in NFKC form, lower case (letters outside ASCII
// too), each run of whitespace one space. A capital and a small accented
// letter are the same, an accented letter written as one character or as a
// letter plus an accent is the same, and so are the fi ligature and "fi".
export function snippetNameKey(name: string): string {
  return name.normalize('NFKC').toLowerCase().replaceAll(/\s+/gu, ' ').trim()
}

export interface Snippet {
  createdAt: string
  createdBy: EmailAddress
  id: string
  name: string
  text: string
  updatedAt: string
  updatedBy: EmailAddress
}

export interface SnippetQuery {
  cursor: string | null
  mailbox: EmailAddress
  search: string | null
}

interface SnippetRow {
  created_at: string
  created_by: string
  id: string
  name: string
  text: string
  updated_at: string
  updated_by: string
}

const pageSize = 50

function toSnippet(row: SnippetRow): Snippet {
  return {
    createdAt: row.created_at,
    createdBy: storedAddress(row.created_by),
    id: row.id,
    name: row.name,
    text: row.text,
    updatedAt: row.updated_at,
    updatedBy: storedAddress(row.updated_by)
  }
}

function encodeCursor(nameKey: string, id: string): string {
  return btoa(JSON.stringify([nameKey, id]))
}

const decodeCursor = Schema.decodeUnknownOption(
  Schema.Tuple([Schema.String, Schema.String])
)

function readCursor(cursor: string): Option.Option<readonly [string, string]> {
  try {
    return decodeCursor(JSON.parse(atob(cursor)))
  } catch {
    return Option.none()
  }
}

// What a person typed, for LIKE: the wildcards and the escape character
// itself stand for themselves.
function escapeLike(value: string): string {
  return value.replaceAll(/[\\%_]/g, (character) => `\\${character}`)
}

interface SnippetQueriesShape {
  // 'nameTaken' when the mailbox has a snippet of that name; nothing is
  // written then.
  createSnippet: (snippet: {
    id: string
    mailbox: EmailAddress
    name: string
    person: EmailAddress
    text: string
  }) => Effect.Effect<'created' | 'nameTaken', Failure>
  // Deletes nothing when the snippet is not in that mailbox.
  deleteSnippet: (
    mailbox: EmailAddress,
    id: string
  ) => Effect.Effect<void, Failure>
  findSnippet: (
    mailbox: EmailAddress,
    id: string
  ) => Effect.Effect<Option.Option<Snippet>, Failure>
  // 50 a page, by name as it is compared (its key).
  listSnippets: (query: SnippetQuery) => Effect.Effect<
    { nextCursor: string | null; snippets: readonly Snippet[] },
    Failure
  >
  // seen: the updatedAt the writer last read. 'changed' when the snippet is
  // a later version now; nothing is written then.
  updateSnippet: (snippet: {
    id: string
    mailbox: EmailAddress
    name: string
    person: EmailAddress
    seen: string
    text: string
  }) => Effect.Effect<'changed' | 'nameTaken' | 'notFound' | 'updated', Failure>
}

export class SnippetQueries extends Context.Service<
  SnippetQueries,
  SnippetQueriesShape
>()('SnippetQueries') {
  static readonly layer: Layer.Layer<SnippetQueries, never, SqlClient> =
    Layer.effect(
      SnippetQueries,
      Effect.gen(function* () {
        const sql = yield* SqlClient

        const now = Effect.map(Clock.currentTimeMillis, (millis) =>
          new Date(millis).toISOString()
        )

        return SnippetQueries.of({
          createSnippet: timed(
            'createSnippet',
            (snippet: {
              id: string
              mailbox: EmailAddress
              name: string
              person: EmailAddress
              text: string
            }) =>
              Effect.gen(function* () {
                const at = yield* now
                const written = yield* sql<{ id: string }>`
                  INSERT INTO snippets (
                    id, mailbox_address, name, name_key, text, created_by, updated_by,
                    created_at, updated_at
                  ) VALUES (
                    ${snippet.id}, ${snippet.mailbox}, ${snippet.name},
                    ${snippetNameKey(snippet.name)}, ${snippet.text},
                    ${snippet.person}, ${snippet.person}, ${at}, ${at}
                  )
                  ON CONFLICT DO NOTHING
                  RETURNING id
                `

                return written.length > 0 ? ('created' as const) : ('nameTaken' as const)
              })
          ),

          deleteSnippet: timed('deleteSnippet', (mailbox: EmailAddress, id: string) =>
            sql`
              DELETE FROM snippets WHERE id = ${id} AND mailbox_address = ${mailbox}
            `.pipe(Effect.asVoid)
          ),

          findSnippet: timed('findSnippet', (mailbox: EmailAddress, id: string) =>
            sql<SnippetRow>`
              SELECT id, name, text, created_by, updated_by, created_at, updated_at
              FROM snippets WHERE id = ${id} AND mailbox_address = ${mailbox}
            `.pipe(
              Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), toSnippet))
            )
          ),

          listSnippets: timed('listSnippets', (query: SnippetQuery) =>
            Effect.gen(function* () {
              const conditions: Fragment[] = [sql`mailbox_address = ${query.mailbox}`]

              if (query.search !== null) {
                const pattern = `%${escapeLike(query.search)}%`

                conditions.push(sql`(
                  name LIKE ${pattern} ESCAPE '\\' OR text LIKE ${pattern} ESCAPE '\\'
                )`)
              }

              const cursor =
                query.cursor === null ? Option.none() : readCursor(query.cursor)

              if (Option.isSome(cursor)) {
                const [nameKey, id] = cursor.value

                conditions.push(sql`(
                  name_key > ${nameKey}
                  OR (name_key = ${nameKey} AND id > ${id})
                )`)
              }

              const rows = yield* sql<SnippetRow & { name_key: string }>`
                SELECT id, name, name_key, text, created_by, updated_by, created_at,
                  updated_at
                FROM snippets
                WHERE ${sql.and(conditions)}
                ORDER BY name_key, id
                LIMIT ${pageSize + 1}
              `
              const page = rows.slice(0, pageSize)
              const last = page.at(-1)

              return {
                nextCursor:
                  rows.length > pageSize && last !== undefined
                    ? encodeCursor(last.name_key, last.id)
                    : null,
                snippets: page.map(toSnippet)
              }
            })
          ),

          updateSnippet: timed(
            'updateSnippet',
            (snippet: {
              id: string
              mailbox: EmailAddress
              name: string
              person: EmailAddress
              seen: string
              text: string
            }) =>
              Effect.gen(function* () {
                const taken = yield* sql<{ id: string }>`
                  SELECT id FROM snippets
                  WHERE mailbox_address = ${snippet.mailbox}
                    AND name_key = ${snippetNameKey(snippet.name)}
                    AND id <> ${snippet.id}
                `

                if (taken.length > 0) {
                  return 'nameTaken' as const
                }

                // Another rename may take the name between the check and
                // this update; the unique index refuses it then. The update
                // also needs the snippet to be the version the writer saw.
                const updated = yield* sql<{ id: string }>`
                  UPDATE OR IGNORE snippets SET
                    name = ${snippet.name},
                    name_key = ${snippetNameKey(snippet.name)},
                    text = ${snippet.text},
                    updated_by = ${snippet.person},
                    updated_at = ${yield* now}
                  WHERE id = ${snippet.id} AND mailbox_address = ${snippet.mailbox}
                    AND updated_at = ${snippet.seen}
                  RETURNING id
                `

                if (updated.length > 0) {
                  return 'updated' as const
                }

                const found = yield* sql<{ updated_at: string }>`
                  SELECT updated_at FROM snippets
                  WHERE id = ${snippet.id} AND mailbox_address = ${snippet.mailbox}
                `
                const current = found[0]

                if (current === undefined) {
                  return 'notFound' as const
                }

                return current.updated_at === snippet.seen
                  ? ('nameTaken' as const)
                  : ('changed' as const)
              })
          )
        })
      })
    )
}
