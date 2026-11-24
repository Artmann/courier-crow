import { Schema } from 'effect'
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api'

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
  // A failed send that may have reached the recipient anyway.
  isOutcomeUncertain: Schema.Boolean,
  // What to tell the person about a failed send, as on a thread's messages.
  notice: Schema.NullOr(Schema.String),
  // When a send last claimed the message. Null for one never sent.
  queuedAt: Schema.NullOr(Schema.String),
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

  // Deletes a draft for everyone with access to the mailbox: its attachments,
  // the message and, for a new message, its thread.
  HttpApiEndpoint.delete('discardDraft', '/api/drafts/:id', {
    error: errors,
    params: { id: Schema.String },
    success: HttpApiSchema.NoContent
  }),

  // A message that has been queued for more than 5 minutes: the send never
  // finished. It becomes failed and uncertain, so a retry asks first.
  HttpApiEndpoint.post('giveUpMessage', '/api/messages/:id/give-up', {
    error: errors,
    params: { id: Schema.String },
    success: OutgoingMessage
  }),

  HttpApiEndpoint.post('sendDraft', '/api/drafts/:id/send', {
    error: errors,
    params: { id: Schema.String },
    success: OutgoingMessage
  }),

  // The body is optional. Retrying a send that may have gone out needs
  // confirmPossibleDuplicate: true.
  HttpApiEndpoint.post('retryMessage', '/api/messages/:id/retry', {
    error: errors,
    params: { id: Schema.String },
    // Null stands for no body at all.
    payload: [
      Schema.Null,
      Schema.Struct({
        confirmPossibleDuplicate: Schema.optional(Schema.Boolean)
      })
    ],
    success: OutgoingMessage
  })
) {}
