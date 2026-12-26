import { expect, test } from 'bun:test'

import { findSiteIcon } from './site-icon'

// A website by address. Anything else is a 404 page. A response made by hand
// has no address, so the home page is read as if nothing redirected it.
function site(pages: Record<string, () => Response>) {
  const asked: string[] = []

  return {
    asked,
    fetcher: async (url: string) => {
      asked.push(url)

      return (
        pages[url]?.() ??
        new Response('<h1>Not found</h1>', { headers: { 'content-type': 'text/html' }, status: 404 })
      )
    }
  }
}

const image = (body: string, contentType = 'image/png') => () =>
  new Response(body, { headers: { 'content-type': contentType } })

const page = (html: string) => () =>
  new Response(html, { headers: { 'content-type': 'text/html' } })

async function found(pages: Record<string, () => Response>) {
  const { asked, fetcher } = site(pages)
  const icon = await findSiteIcon('acme.dev', fetcher)

  return {
    asked: asked.slice(1),
    icon:
      icon === null
        ? null
        : { body: new TextDecoder().decode(icon.body), contentType: icon.contentType }
  }
}

test('takes the drawing a page names before its other icons', async () => {
  expect(
    await found({
      'https://acme.dev/': page(
        '<link rel="apple-touch-icon" href="/phone.png"><link rel="shortcut icon" href="/small.png"><link rel="icon" href="/logo.svg">'
      ),
      'https://acme.dev/logo.svg': image('<svg/>', 'image/svg+xml; charset=utf-8')
    })
  ).toEqual({
    asked: ['https://acme.dev/logo.svg'],
    icon: { body: '<svg/>', contentType: 'image/svg+xml' }
  })
})

test('goes on to the next icon when one is missing, too large or not an image', async () => {
  expect(
    await found({
      'https://acme.dev/': page(
        '<link rel="icon" href="/gone.png"><link rel="icon" href="/huge.png"><link rel="icon" href="/page.png">'
      ),
      'https://acme.dev/favicon.ico': image('icon', 'image/x-icon'),
      'https://acme.dev/huge.png': image('x'.repeat(256 * 1024 + 1)),
      'https://acme.dev/page.png': page('<p>Sign in</p>')
    })
  ).toEqual({
    asked: [
      'https://acme.dev/gone.png',
      'https://acme.dev/huge.png',
      'https://acme.dev/page.png',
      'https://acme.dev/favicon.ico'
    ],
    icon: { body: 'icon', contentType: 'image/x-icon' }
  })
})

test('asks only for icons over https', async () => {
  expect(
    await found({
      'https://acme.dev/': page(
        '<link rel="icon" href="http://acme.dev/a.png"><link rel="icon" href="data:image/png;base64,AA"><link rel="stylesheet" href="/a.css">'
      )
    })
  ).toEqual({ asked: ['https://acme.dev/favicon.ico'], icon: null })
})

test('a domain without a website has no icon', async () => {
  expect(
    await findSiteIcon('acme.dev', async () => {
      throw new TypeError('Unable to connect.')
    })
  ).toEqual(null)
})
