import { Schema } from 'effect'
import { HttpApiEndpoint, HttpApiGroup } from 'effect/http-api'

import {
  Conflict,
  Forbidden,
  NotFound,
  NotSignedIn,
  PayloadTooLarge,
  SomethingWentWrong,
  Unprocessable
} from '../http-errors'

const errors = [
  NotSignedIn,
  Forbidden,
  NotFound,
  Conflict,
  PayloadTooLarge,
  Unprocessable,
  SomethingWentWrong
]

// A draft, or a message that was sent or failed. "message" tells the person
// what happened when the send failed, and is null otherwise.
export const OutgoingMessage = Schema.Struct({
  attachments: Schema.Array(
    Schema.Struct({
      contentType: Schema.String,
      filename: Schema.String,
      id: Schema.String,
      sizeInBytes: Schema.Number
    })
  ),
  cc: Schema.Array(Schema.String),
  createdAt: Schema.String,
  failureReason: Schema.NullOr(Schema.String),
  from: Schema.Struct({
    address: Schema.String,
    name: Schema.NullOr(Schema.String)
  }),
  id: Schema.String,
  message: Schema.NullOr(Schema.String),
  rfcMessageId: Schema.NullOr(Schema.String),
  sentAt: Schema.NullOr(Schema.String),
  state: Schema.Literals(['draft', 'failed', 'queued', 'received', 'sent']),
  subject: Schema.String,
  text: Schema.String,
  threadId: Schema.String,
  to: Schema.Array(Schema.String)
})

const DraftBody = Schema.Struct({
  attachmentIds: Schema.Array(Schema.String),
  cc: Schema.Array(Schema.String),
  replyToMessageId: Schema.optional(Schema.String),
  subject: Schema.String,
  text: Schema.String,
  to: Schema.Array(Schema.String)
})

export class SendingApi extends HttpApiGroup.make('sending').add(
  // The bytes of the file are the request body. The content type comes from
  // the Content-Type header and the name from the "filename" query.
  HttpApiEndpoint.post('uploadAttachment', '/api/mailboxes/:address/attachments', {
    error: errors,
    params: { address: Schema.String },
    query: { filename: Schema.optional(Schema.String) },
    success: Schema.Struct({ id: Schema.String })
  }),

  HttpApiEndpoint.post('createDraft', '/api/mailboxes/:address/drafts', {
    error: errors,
    params: { address: Schema.String },
    payload: DraftBody,
    success: OutgoingMessage
  }),

  HttpApiEndpoint.put('updateDraft', '/api/drafts/:id', {
    error: errors,
    params: { id: Schema.String },
    payload: DraftBody,
    success: OutgoingMessage
  }),

  HttpApiEndpoint.post('sendDraft', '/api/drafts/:id/send', {
    error: errors,
    params: { id: Schema.String },
    success: OutgoingMessage
  }),

  HttpApiEndpoint.post('retryMessage', '/api/messages/:id/retry', {
    error: errors,
    params: { id: Schema.String },
    success: OutgoingMessage
  })
) {}
