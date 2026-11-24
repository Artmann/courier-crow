import { Schema } from 'effect'
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api'

import {
  Conflict,
  Forbidden,
  NotFound,
  NotSignedIn,
  SomethingWentWrong,
  Unprocessable
} from '../http-errors'

const errors = [NotSignedIn, Forbidden, NotFound, Conflict, Unprocessable, SomethingWentWrong]

export const Snippet = Schema.Struct({
  createdAt: Schema.String,
  createdBy: Schema.String,
  id: Schema.String,
  name: Schema.String,
  // Placeholders such as {{firstName}} are plain text to the API.
  text: Schema.String,
  updatedAt: Schema.String,
  updatedBy: Schema.String
})

const SnippetBody = Schema.Struct({ name: Schema.String, text: Schema.String })

export class SnippetsApi extends HttpApiGroup.make('snippets').add(
  HttpApiEndpoint.get('listSnippets', '/api/mailboxes/:address/snippets', {
    error: errors,
    params: { address: Schema.String },
    query: {
      cursor: Schema.optional(Schema.String),
      search: Schema.optional(Schema.String)
    },
    success: Schema.Struct({
      nextCursor: Schema.NullOr(Schema.String),
      snippets: Schema.Array(Snippet)
    })
  }),

  HttpApiEndpoint.post('createSnippet', '/api/mailboxes/:address/snippets', {
    error: errors,
    params: { address: Schema.String },
    payload: SnippetBody,
    success: Snippet
  }),

  // updatedAt: the snippet's updatedAt as the writer last read it. When
  // someone else changed it since, the answer is 409 and nothing changes.
  HttpApiEndpoint.put('updateSnippet', '/api/mailboxes/:address/snippets/:id', {
    error: errors,
    params: { address: Schema.String, id: Schema.String },
    payload: Schema.Struct({ ...SnippetBody.fields, updatedAt: Schema.String }),
    success: Snippet
  }),

  // Deleting a snippet that is gone already succeeds too.
  HttpApiEndpoint.delete('deleteSnippet', '/api/mailboxes/:address/snippets/:id', {
    error: errors,
    params: { address: Schema.String, id: Schema.String },
    success: HttpApiSchema.NoContent
  })
) {}
