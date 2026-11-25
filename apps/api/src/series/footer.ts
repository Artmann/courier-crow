import type { DomainName } from '@couriercrow/core'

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

// Elements that never have an end tag.
const voidElements = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr'
])

// The footer goes after the app's content. Whatever the app left open (a
// comment, a <style>, a hidden <div>) is closed first, so it cannot hide the
// footer. The HTML is read with HTMLRewriter (in Workers and in Bun); when
// that fails, the footer is put before the last </body> or at the end.
export async function withHtmlFooter(
  html: string,
  postalAddress: string,
  url: string
): Promise<string> {
  const footer = `<div style="margin-top:32px;font-size:12px;color:#666"><p>${escapeHtml(postalAddress)}</p><p><a href="${escapeHtml(url)}">Unsubscribe</a></p></div>`

  try {
    return await closeAndAppend(html, footer)
  } catch {
    return appendHtmlFooter(html, footer)
  }
}

// Before the last </body>, found without changing the case of the HTML
// (lower-casing can change its length), or at the end.
export function appendHtmlFooter(html: string, footer: string): string {
  const closing = [...html.matchAll(/<\/body\s*>/gi)].at(-1)?.index

  return closing === undefined
    ? `${html}${footer}`
    : `${html.slice(0, closing)}${footer}${html.slice(closing)}`
}

// An HTML comment opened and never closed.
function hasOpenComment(html: string): boolean {
  return html.lastIndexOf('<!--') > html.lastIndexOf('-->')
}

async function closeAndAppend(html: string, footer: string): Promise<string> {
  // The elements of the app's content that are open, innermost last.
  const open: string[] = []
  let isPlaced = false

  const closers = () =>
    [...open]
      .reverse()
      .map((tag) => `</${tag}>`)
      .join('')

  const rewriter = new HTMLRewriter()
    .on('*', {
      element(element) {
        const tag = element.tagName.toLowerCase()

        if (tag === 'body') {
          element.onEndTag((end) => {
            end.before(`${closers()}${footer}`, { html: true })
            isPlaced = true
          })

          return
        }

        if (
          tag === 'html' ||
          tag === 'head' ||
          voidElements.has(tag) ||
          element.selfClosing ||
          !element.canHaveContent
        ) {
          return
        }

        open.push(tag)
        // Called for its own end tag, and also when an outer end tag (a
        // </body>) closes it implicitly: then it was left open.
        element.onEndTag((end) => {
          if (end.name.toLowerCase() !== tag) {
            return
          }

          const index = open.lastIndexOf(tag)

          if (index !== -1) {
            open.splice(index, 1)
          }
        })
      }
    })
    .onDocument({
      end(end) {
        if (!isPlaced) {
          end.append(`${hasOpenComment(html) ? '-->' : ''}${closers()}${footer}`, {
            html: true
          })
        }
      }
    })

  return rewriter.transform(new Response(html)).text()
}

export function withTextFooter(text: string, postalAddress: string, url: string): string {
  return `${text}\n\n--\n${postalAddress}\nUnsubscribe: ${url}`
}
