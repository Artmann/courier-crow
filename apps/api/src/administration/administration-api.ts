import { CurrentState } from '@mailbox/core'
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

const errors = [
  NotSignedIn,
  Forbidden,
  NotFound,
  Conflict,
  Unprocessable,
  SomethingWentWrong
]

// The body is checked by the handler, so a list that is not valid answers
// with the 422 message that tells the CLI what to do.
export class AdministrationApi extends HttpApiGroup.make('administration').add(
  HttpApiEndpoint.get('state', '/api/admin/state', {
    error: errors,
    success: CurrentState
  }),

  HttpApiEndpoint.post('applyChanges', '/api/admin/changes', {
    error: errors,
    payload: Schema.Unknown,
    success: HttpApiSchema.NoContent
  }),

  // Deletes part of the mail per call. isFinished is false while there is
  // more to delete: the CLI calls again until it is true.
  HttpApiEndpoint.delete('purgeMailbox', '/api/admin/mailboxes/:address', {
    error: errors,
    params: { address: Schema.String },
    success: Schema.Struct({
      deletedMessages: Schema.Number,
      isFinished: Schema.Boolean
    })
  }),

  HttpApiEndpoint.get('version', '/api/admin/version', {
    error: errors,
    success: Schema.Struct({ version: Schema.String })
  })
) {}
