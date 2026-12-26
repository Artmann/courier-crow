import { Schema } from 'effect'
import { HttpApiEndpoint, HttpApiGroup } from 'effect/http-api'

import { DeliveryProblem } from '../delivery/delivery-problem'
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

const State = Schema.Literals(['failed', 'queued', 'sent'])

// What came of a send. notice tells the app what happened when it failed,
// and is null otherwise.
export const SendResult = Schema.Struct({
  id: Schema.String,
  // A failed send that may have reached the recipient anyway.
  isOutcomeUncertain: Schema.Boolean,
  notice: Schema.NullOr(Schema.String),
  state: State
})

// A message an app sent, as stored. A message that has been queued for more
// than 5 minutes shows as failed and uncertain: its send never finished.
export const TransactionalMessage = Schema.Struct({
  createdAt: Schema.String,
  // Why the recipient did not get a sent message, or that they marked it as
  // spam. Empty when nothing is known.
  deliveryProblems: Schema.Array(DeliveryProblem),
  failureReason: Schema.NullOr(Schema.String),
  from: Schema.String,
  id: Schema.String,
  idempotencyKey: Schema.String,
  isOutcomeUncertain: Schema.Boolean,
  notice: Schema.NullOr(Schema.String),
  replyTo: Schema.NullOr(Schema.String),
  sentAt: Schema.NullOr(Schema.String),
  state: State,
  subject: Schema.String,
  templateName: Schema.String,
  to: Schema.String
})

// idempotencyKey is optional here so a missing one gets its own message.
const SendBody = Schema.Struct({
  allowDuplicate: Schema.optional(Schema.Boolean),
  from: Schema.String,
  html: Schema.String,
  idempotencyKey: Schema.optional(Schema.String),
  replyTo: Schema.optional(Schema.NullOr(Schema.String)),
  subject: Schema.String,
  templateName: Schema.optional(Schema.String),
  text: Schema.String,
  to: Schema.String
})

// For apps declared in mail.config.ts, calling with their service token.
export class TransactionalApi extends HttpApiGroup.make('transactional').add(
  HttpApiEndpoint.post('sendMessage', '/api/transactional/messages', {
    error: errors,
    payload: SendBody,
    success: SendResult
  }),

  // Only a message of the calling app.
  HttpApiEndpoint.get('getMessage', '/api/transactional/messages/:id', {
    error: errors,
    params: { id: Schema.String },
    success: TransactionalMessage
  })
) {}
