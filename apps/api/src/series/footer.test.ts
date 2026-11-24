import { describe, expect, test } from 'bun:test'

import { appendHtmlFooter, withHtmlFooter } from './footer'

const url = 'https://mail.acme.dev/u/abc'
const footer = `<div style="margin-top:32px;font-size:12px;color:#666"><p>Acme</p><p><a href="${url}">Unsubscribe</a></p></div>`

describe('withHtmlFooter', () => {
  test('puts the footer before </body>, or at the end', async () => {
    expect([
      await withHtmlFooter('<p>Hi</p>', 'Acme', url),
      await withHtmlFooter('<html><body><p>Hi</p></BODY></html>', 'Acme', url)
    ]).toEqual([`<p>Hi</p>${footer}`, `<html><body><p>Hi</p>${footer}</BODY></html>`])
  })

  test('closes what the app left open, so nothing hides the footer', async () => {
    expect([
      await withHtmlFooter('<p>Hi</p><!-- a comment that never ends', 'Acme', url),
      await withHtmlFooter('<style>p { color: red }', 'Acme', url),
      await withHtmlFooter(
        '<html><body><div style="display:none"><p>Hidden</p></body></html>',
        'Acme',
        url
      )
    ]).toEqual([
      `<p>Hi</p><!-- a comment that never ends-->${footer}`,
      `<style>p { color: red }</style>${footer}`,
      `<html><body><div style="display:none"><p>Hidden</p></div>${footer}</body></html>`
    ])
  })

  test('finds </body> after characters whose lower case is longer', async () => {
    const html = '<html><body><p>İİİİ</p></body></html>'

    expect([await withHtmlFooter(html, 'Acme', url), appendHtmlFooter(html, footer)]).toEqual([
      `<html><body><p>İİİİ</p>${footer}</body></html>`,
      `<html><body><p>İİİİ</p>${footer}</body></html>`
    ])
  })
})
