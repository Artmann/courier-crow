import { Clock, Effect, Option } from 'effect'

import { SeriesQueries } from '../database/series-queries'

// The public unsubscribe page and the unsubscribe mail address. These are
// the only ways in without a sign-in: they take a token and nothing else.

// A token as we make them: 52 characters of base32, which carries nothing in
// its case, so a token is read in lower case wherever it comes from. Anything
// else under /u/ is not ours.
const tokenPattern = /^[a-z2-7]{52}$/

function readToken(value: string | undefined): string | null {
  const token = value?.toLowerCase()

  return token !== undefined && tokenPattern.test(token) ? token : null
}

// The token of a path that is exactly /u/<token>, or null.
export function unsubscribeTokenOf(pathname: string): string | null {
  return readToken(/^\/u\/([^/]*)$/.exec(pathname)?.[1])
}

export function isUnsubscribePath(pathname: string): boolean {
  return pathname.startsWith('/u/')
}

// The token of unsubscribe+<token>@<domain>, or null for any other address.
export function unsubscribeTokenOfAddress(address: string): string | null {
  const separator = address.lastIndexOf('@')
  const local = separator === -1 ? '' : address.slice(0, separator)
  const prefix = 'unsubscribe+'

  if (!local.toLowerCase().startsWith(prefix)) {
    return null
  }

  return readToken(local.slice(prefix.length))
}

const pageHeaders = {
  'cache-control': 'no-store',
  // No script, no style, no frames; the one form posts back here.
  'content-security-policy':
    "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'content-type': 'text/html; charset=utf-8',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  // For browsers that do not read frame-ancestors.
  'x-frame-options': 'DENY',
  'x-robots-tag': 'noindex'
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function page(title: string, body: string, status = 200): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head><body><main>${body}</main></body></html>`,
    { headers: pageHeaders, status }
  )
}

function successPage(): Response {
  return page(
    'Unsubscribed',
    '<h1>You are unsubscribed.</h1><p>You will still get mail about your account.</p>'
  )
}

export function notFoundPage(): Response {
  return page('Not found', '<h1>This page does not exist.</h1>', 404)
}

export function failurePage(): Response {
  return page(
    'Something went wrong',
    '<h1>Something went wrong.</h1><p>Try again in a moment.</p>',
    500
  )
}

export function methodNotAllowed(): Response {
  const response = page('Not allowed', '<h1>This page only takes GET and POST.</h1>', 405)

  response.headers.set('allow', 'GET, POST')

  return response
}

// Suppresses the address of a known token for its app. An unknown token
// does nothing.
export function unsubscribeByToken(token: string) {
  return Effect.gen(function* () {
    const queries = yield* SeriesQueries
    const found = yield* queries.findToken(token)

    if (Option.isSome(found)) {
      yield* queries.unsubscribe(
        found.value.appName,
        found.value.address,
        new Date(yield* Clock.currentTimeMillis).toISOString()
      )
    }
  })
}

// GET asks; POST (the page's button, or a mail client's one-click)
// unsubscribes. An unknown token gets the success page either way, so the
// page does not tell whether a token exists.
export function unsubscribePage(method: 'GET' | 'POST', token: string) {
  return Effect.gen(function* () {
    if (method === 'POST') {
      yield* unsubscribeByToken(token)

      return successPage()
    }

    const found = yield* (yield* SeriesQueries).findToken(token)

    if (Option.isNone(found)) {
      return successPage()
    }

    return page(
      'Unsubscribe',
      `<h1>Unsubscribe ${escapeHtml(found.value.address)} from ${escapeHtml(found.value.appName)} mail?</h1><form method="post"><button type="submit">Unsubscribe</button></form>`
    )
  })
}
