import { Schema } from 'effect'
import { HttpApiEndpoint, HttpApiGroup } from 'effect/http-api'

import { DeliveryProblemKind } from '../delivery/delivery-problem'
import {
  Forbidden,
  NotFound,
  NotSignedIn,
  SomethingWentWrong
} from '../http-errors'
import { TransactionalMessage } from './transactional-api'

const errors = [NotSignedIn, Forbidden, NotFound, SomethingWentWrong]

export const AppSummary = Schema.Struct({
  domain: Schema.String,
  name: Schema.String
})

const LogEntry = Schema.Struct({
  createdAt: Schema.String,
  deliveryProblemKind: Schema.NullOr(DeliveryProblemKind),
  id: Schema.String,
  isOutcomeUncertain: Schema.Boolean,
  state: Schema.Literals(['failed', 'queued', 'sent']),
  subject: Schema.String,
  templateName: Schema.String,
  to: Schema.String
})

// One message with what was sent. html and text are null once the bodies
// are no longer kept (after 30 days); isBodyExpired says so.
const LogMessage = Schema.Struct({
  ...TransactionalMessage.fields,
  html: Schema.NullOr(Schema.String),
  isBodyExpired: Schema.Boolean,
  text: Schema.NullOr(Schema.String)
})

// The log of what apps sent, for the people listed as their viewers.
export class AppLogApi extends HttpApiGroup.make('appLog').add(
  HttpApiEndpoint.get('listApps', '/api/apps', {
    error: errors,
    success: Schema.Struct({ apps: Schema.Array(AppSummary) })
  }),

  // 50 per page, newest first.
  HttpApiEndpoint.get('listAppMessages', '/api/apps/:name/messages', {
    error: errors,
    params: { name: Schema.String },
    query: {
      cursor: Schema.optional(Schema.String),
      search: Schema.optional(Schema.String),
      state: Schema.optional(Schema.Literals(['all', 'failed']))
    },
    success: Schema.Struct({
      messages: Schema.Array(LogEntry),
      nextCursor: Schema.NullOr(Schema.String)
    })
  }),

  HttpApiEndpoint.get('appMessage', '/api/apps/:name/messages/:id', {
    error: errors,
    params: { id: Schema.String, name: Schema.String },
    success: LogMessage
  })
) {}
