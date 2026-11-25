import type { Effect, Schema } from 'effect'

import { CloudflareError } from './cloudflare-client'

export interface CloudflarePage<Value> {
  result: Value
  totalPages: number
}

export const paidPlanMessage =
  "Sending mail needs the Workers Paid plan ($5 a month). Upgrade the account in the Cloudflare dashboard, then run deploy again. Courier Crow needs that plan for D1's query limits too: without it the daily clean-up and received mail with many attachments fail."

// Lets one call say what an error means. Returns undefined to leave the
// error to the general rules.
export type Interpret = (
  status: number,
  messages: readonly string[]
) => CloudflareError | undefined

// The HTTP calls the live methods are built from. Every call has a 30 second
// timeout and its response decoded.
export interface LiveApi {
  // /accounts/<id>
  account: string
  accountId: string
  // The hostname of the Courier Crow app.
  hostname: string
  get: <Value extends Schema.Constraint>(
    path: string,
    schema: Value,
    urlParams?: Record<string, string>
  ) => Effect.Effect<
    CloudflarePage<Value['Type']>,
    CloudflareError,
    Value['DecodingServices']
  >
  // A list endpoint, read page by page. `what` names the list in the error
  // for a list that never ends.
  getAll: <Item extends Schema.Constraint>(
    path: string,
    item: Item,
    what: string,
    urlParams?: Record<string, string>
  ) => Effect.Effect<
    Item['Type'][],
    CloudflareError,
    Item['DecodingServices']
  >
  remove: (path: string) => Effect.Effect<void, CloudflareError>
  write: <Value extends Schema.Constraint>(
    method: 'POST' | 'PUT',
    path: string,
    body: unknown,
    schema: Value,
    interpret?: Interpret
  ) => Effect.Effect<
    Value['Type'],
    CloudflareError,
    Value['DecodingServices']
  >
}

// Ids go into URL paths.
export function segment(value: string): string {
  return encodeURIComponent(value)
}

export function accountNotFound(error: CloudflareError): CloudflareError {
  return error.kind === 'notFound'
    ? new CloudflareError({
        kind: 'notFound',
        message:
          'Cloudflare could not find the account (HTTP 404). Check CLOUDFLARE_ACCOUNT_ID.'
      })
    : error
}

// A forbidden answer names what could not be managed and the permission.
export const accountError =
  (what: string, permission: string) =>
  (error: CloudflareError): CloudflareError =>
    error.kind === 'forbidden'
      ? new CloudflareError({
          kind: 'forbidden',
          message: `The Cloudflare API token cannot manage ${what} in this account. Add the permission ${permission} to the token and run deploy again.`
        })
      : accountNotFound(error)
