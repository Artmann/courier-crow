import { Schema } from 'effect'
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api'

import { DeliveryProblem } from '../delivery/delivery-problem'
import {
  Forbidden,
  NotFound,
  NotSignedIn,
  SomethingWentWrong
} from '../http-errors'

const errors = [NotSignedIn, Forbidden, NotFound, SomethingWentWrong]

const Attachment = Schema.Struct({
  contentType: Schema.String,
  filename: Schema.String,
  id: Schema.String,
  sizeInBytes: Schema.Number
})

const Message = Schema.Struct({
  attachments: Schema.Array(Attachment),
  authentication: Schema.NullOr(
    Schema.Struct({
      dkim: Schema.NullOr(Schema.String),
      dmarc: Schema.NullOr(Schema.String),
      spf: Schema.NullOr(Schema.String)
    })
  ),
  // Received mail a program sent: 'reply' for an automatic reply such as an
  // out-of-office reply, 'list' for list or bulk mail. Null otherwise.
  automatic: Schema.NullOr(Schema.Literals(['list', 'reply'])),
  cc: Schema.Array(Schema.String),
  createdAt: Schema.String,
  // Recipients who did not get a sent message, or marked it as spam.
  deliveryProblems: Schema.Array(DeliveryProblem),
  failureReason: Schema.NullOr(Schema.String),
  from: Schema.Struct({
    address: Schema.String,
    name: Schema.NullOr(Schema.String)
  }),
  html: Schema.NullOr(Schema.String),
  id: Schema.String,
  isOutcomeUncertain: Schema.Boolean,
  isParsed: Schema.Boolean,
  isTruncated: Schema.Boolean,
  // What to tell the person about a failed message. Null for the others.
  notice: Schema.NullOr(Schema.String),
  // When a send last claimed the message. A message queued for more than 5
  // minutes can be given up.
  queuedAt: Schema.NullOr(Schema.String),
  // Where replies go, when a received message says so. Empty otherwise.
  replyTo: Schema.Array(Schema.String),
  rfcMessageId: Schema.NullOr(Schema.String),
  sentAt: Schema.NullOr(Schema.String),
  state: Schema.Literals(['draft', 'failed', 'queued', 'received', 'sent']),
  subject: Schema.String,
  text: Schema.String,
  to: Schema.Array(Schema.String)
})

export const Me = Schema.Struct({
  // The apps whose log the person may read.
  apps: Schema.Array(Schema.Struct({ domain: Schema.String, name: Schema.String })),
  // The name and accent colour of the web app (app.branding).
  branding: Schema.Struct({ accentColor: Schema.NullOr(Schema.String), name: Schema.String }),
  email: Schema.String,
  mailboxes: Schema.Array(
    Schema.Struct({
      address: Schema.String,
      state: Schema.Literals(['active', 'archived']),
      unreadCount: Schema.Number
    })
  ),
  name: Schema.String
})

export const ThreadList = Schema.Struct({
  nextCursor: Schema.NullOr(Schema.String),
  threads: Schema.Array(
    Schema.Struct({
      hasAttachments: Schema.Boolean,
      id: Schema.String,
      isArchived: Schema.Boolean,
      isRead: Schema.Boolean,
      lastMessageAt: Schema.String,
      mailbox: Schema.String,
      // Drafts do not count.
      messageCount: Schema.Number,
      participants: Schema.Array(Schema.String),
      subject: Schema.String
    })
  )
})

export const Thread = Schema.Struct({
  id: Schema.String,
  isArchived: Schema.Boolean,
  isRead: Schema.Boolean,
  mailbox: Schema.String,
  messages: Schema.Array(Message),
  subject: Schema.String
})

export class ReadingApi extends HttpApiGroup.make('reading').add(
  HttpApiEndpoint.get('me', '/api/me', { error: errors, success: Me }),

  // The threads of every mailbox the person has access to, archived ones
  // included, 200 a page, newest first. The web app keeps them and filters
  // and sorts them itself.
  HttpApiEndpoint.get('listAllThreads', '/api/threads', {
    error: errors,
    query: {
      cursor: Schema.optional(Schema.String),
      search: Schema.optional(Schema.String)
    },
    success: ThreadList
  }),

  HttpApiEndpoint.get('listThreads', '/api/mailboxes/:address/threads', {
    error: errors,
    params: { address: Schema.String },
    query: {
      cursor: Schema.optional(Schema.String),
      filter: Schema.optional(Schema.Literals(['archived', 'open', 'unread'])),
      search: Schema.optional(Schema.String)
    },
    success: ThreadList
  }),

  HttpApiEndpoint.get('thread', '/api/threads/:id', {
    error: errors,
    params: { id: Schema.String },
    success: Thread
  }),

  HttpApiEndpoint.post('setThreadFlags', '/api/threads/:id/flags', {
    error: errors,
    params: { id: Schema.String },
    payload: Schema.Struct({
      isArchived: Schema.optional(Schema.Boolean),
      isRead: Schema.optional(Schema.Boolean)
    }),
    success: HttpApiSchema.NoContent
  }),

  HttpApiEndpoint.get('attachment', '/api/attachments/:id', {
    error: errors,
    params: { id: Schema.String },
    success: Schema.Uint8Array.pipe(
      HttpApiSchema.asUint8Array({ contentType: 'application/octet-stream' })
    )
  }),

  // The icon of the website of a domain the person has a mailbox at.
  HttpApiEndpoint.get('domainIcon', '/api/domains/:domain/icon', {
    error: errors,
    params: { domain: Schema.String },
    success: Schema.Uint8Array.pipe(
      HttpApiSchema.asUint8Array({ contentType: 'image/*' })
    )
  }),

  HttpApiEndpoint.get('rawMessage', '/api/messages/:id/raw', {
    error: errors,
    params: { id: Schema.String },
    success: Schema.Uint8Array.pipe(
      HttpApiSchema.asUint8Array({ contentType: 'message/rfc822' })
    )
  })
) {}
