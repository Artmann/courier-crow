import { contactStatuses } from '@couriercrow/core'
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

export const Contact = Schema.Struct({
  address: Schema.String,
  firstContactAt: Schema.String,
  lastMessageAt: Schema.String,
  lastReceivedAt: Schema.NullOr(Schema.String),
  lastSentAt: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
  note: Schema.String,
  // When the note was last written; null while it never was. A PUT of the
  // note sends it back.
  noteUpdatedAt: Schema.NullOr(Schema.String),
  receivedCount: Schema.Number,
  sentCount: Schema.Number,
  status: Schema.Literals(contactStatuses),
  wroteFirst: Schema.Literals(['contact', 'mailbox'])
})

// filter: all (the default), waiting, replied or status:<status>.
// waitingDays: for waiting, how many days ago our last mail went at least; 5
// when left out.
const listQuery = {
  filter: Schema.optional(Schema.String),
  search: Schema.optional(Schema.String),
  waitingDays: Schema.optional(Schema.String)
}

export class ContactsApi extends HttpApiGroup.make('contacts').add(
  HttpApiEndpoint.get('listContacts', '/api/mailboxes/:address/contacts', {
    error: errors,
    params: { address: Schema.String },
    query: { ...listQuery, cursor: Schema.optional(Schema.String) },
    success: Schema.Struct({
      contacts: Schema.Array(Contact),
      nextCursor: Schema.NullOr(Schema.String)
    })
  }),

  // At most 10,000 rows; a larger list is refused.
  HttpApiEndpoint.get('exportContacts', '/api/mailboxes/:address/contacts.csv', {
    error: errors,
    params: { address: Schema.String },
    query: listQuery,
    success: Schema.Uint8Array.pipe(
      HttpApiSchema.asUint8Array({ contentType: 'text/csv' })
    )
  }),

  // The summary and the first 50 threads with them, the latest first.
  HttpApiEndpoint.get('contact', '/api/mailboxes/:address/contacts/:contactAddress', {
    error: errors,
    params: { address: Schema.String, contactAddress: Schema.String },
    success: Schema.Struct({
      contact: Contact,
      threads: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          isRead: Schema.Boolean,
          lastMessageAt: Schema.String,
          subject: Schema.String
        })
      )
    })
  }),

  // What is left out stays as it is. A note comes with the noteUpdatedAt of
  // the contact as the writer last read it; when someone else wrote the note
  // since, the answer is 409 and nothing changes.
  HttpApiEndpoint.put('updateContact', '/api/mailboxes/:address/contacts/:contactAddress', {
    error: errors,
    params: { address: Schema.String, contactAddress: Schema.String },
    payload: Schema.Struct({
      note: Schema.optional(Schema.String),
      noteUpdatedAt: Schema.optional(Schema.NullOr(Schema.String)),
      status: Schema.optional(Schema.String)
    }),
    success: Contact
  }),

  // How many addresses the mailbox wrote to for the first time today (UTC).
  HttpApiEndpoint.get('outreachToday', '/api/mailboxes/:address/outreach-today', {
    error: errors,
    params: { address: Schema.String },
    success: Schema.Struct({ newAddressesToday: Schema.Number })
  })
) {}
