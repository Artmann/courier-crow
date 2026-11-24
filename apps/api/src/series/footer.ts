import type { DomainName } from '@mailbox/core'

// What the API adds to every series mail at send time: the postal address
// and a way to unsubscribe, in the body and in the headers.

export function unsubscribeUrl(hostname: string, token: string): string {
  return `https://${hostname}/u/${token}`
}

export function unsubscribeAddress(domain: DomainName, token: string): string {
  return `unsubscribe+${token}@${domain}`
}

// List-Unsubscribe with the page (one-click, RFC 8058) and a mailto, which
// works even when the page cannot be reached.
export function unsubscribeHeaders(
  hostname: string,
  domain: DomainName,
  token: string
): Record<string, string> {
  return {
    'List-Unsubscribe': `<${unsubscribeUrl(hostname, token)}>, <mailto:${unsubscribeAddress(domain, token)}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

// The footer goes before the last </body>, or at the end when there is none.
export function withHtmlFooter(html: string, postalAddress: string, url: string): string {
  const footer = `<div style="margin-top:32px;font-size:12px;color:#666"><p>${escapeHtml(postalAddress)}</p><p><a href="${escapeHtml(url)}">Unsubscribe</a></p></div>`
  const closing = html.toLowerCase().lastIndexOf('</body>')

  return closing === -1
    ? `${html}${footer}`
    : `${html.slice(0, closing)}${footer}${html.slice(closing)}`
}

export function withTextFooter(text: string, postalAddress: string, url: string): string {
  return `${text}\n\n--\n${postalAddress}\nUnsubscribe: ${url}`
}
