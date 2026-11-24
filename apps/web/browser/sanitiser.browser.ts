import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test } from '@playwright/test'

// The mail sanitiser in a real Chromium: each payload goes through the
// production prepareMailHtml, its srcdoc is loaded into an iframe, and the
// assertions read the DOM that the browser's own parser built. The payloads
// are the ones that got past earlier versions of the sanitiser (see
// .superpowers/sdd/2026-11-23-mailboxes-slice-1/task-13-findings-round-2.md).

// Built by the test:browser script before Playwright starts.
const bundle = readFileSync(
  join(import.meta.dirname, '.build', 'sanitiser.js'),
  'utf8'
)

const payloads: Record<string, string> = {
  'a relative link written as https:/': '<a href="https:/api/me">a</a>',
  'a relative link written as https:../':
    '<a href="https:../../../api/me">a</a>',
  'a scheme with a space': '<a href="ht tps://x.example">a</a>',
  'a scheme with a control character': '<a href="http\u0001s://x.example">a</a>',
  'a mailto with a space': '<a href="mailto :a@b.example">a</a>',
  'javascript links': [
    '<a href="javascript:alert(1)">a</a>',
    '<a href=" JaVaScRiPt:alert(1)">b</a>',
    '<a href="java&#x09;script:alert(1)">c</a>'
  ].join(''),
  'other schemes and relative links': [
    'data:text/html,x',
    'vbscript:x',
    'file:///etc/passwd',
    '//evil.example/x',
    '/api/me',
    '?x',
    '#frag',
    'tel:123',
    'blob:https://x.example/1',
    'about:blank'
  ]
    .map((href) => `<a href="${href}">x</a><area href="${href}">`)
    .join(''),
  'links that are kept': [
    '<a href="https://ok.example">a</a>',
    '<a href="HTTPS://OK.example/Path">b</a>',
    '<a href="mailto:a@b.example">c</a>'
  ].join(''),
  'SMIL set on an svg link': [
    '<svg><a href="https://ok.example">',
    '<set attributeName="href" to="/api/me"/>',
    '<set attributeName="target" to="_self"/>',
    '<text y="20">x</text></a></svg>'
  ].join(''),
  'declarative shadow DOM, open': [
    '<div><template shadowrootmode="open">',
    '<a href="javascript:alert(1)" target="_self" rel="opener">x</a>',
    '<a href="/api/me">y</a>',
    '<img src="https://img.example/a.png" referrerpolicy="unsafe-url">',
    '<meta name="referrer" content="unsafe-url">',
    '<base href="https://evil.example/">',
    '</template></div>'
  ].join(''),
  'declarative shadow DOM, closed': [
    '<div><template shadowrootmode="closed" shadowrootdelegatesfocus>',
    '<a href="https://ok.example" target="_self">x</a>',
    '</template></div>'
  ].join(''),
  'namespace confusion through form, math and style': [
    '<form><math><mtext></form><form><mglyph><style></math>',
    '<a href=javascript:alert(1) target=_self rel=opener>x</a>',
    '<meta name=referrer content=unsafe-url>'
  ].join(''),
  'MathML href': [
    '<math href="https://evil.example/">',
    '<mi href="javascript:alert(1)">x</mi>',
    '</math>'
  ].join(''),
  'images with relative and http sources': [
    '<img src="/api/me">',
    '<img src="http://img.example/a.png">',
    '<img src="https://img.example/a.png" srcset="https://img.example/b.png 2x">'
  ].join('')
}

// What the browser built from one prepared message.
type Report = {
  // Elements that must never be in the document.
  forbidden: string[]
  // Links that are not absolute http, https or mailto, or that may open with
  // an opener or a referrer.
  badLinks: string[]
  // Elements other than links and images that carry an href or a src.
  otherReferences: string[]
  // Every meta: only the two the sanitiser adds may be there.
  metas: string[]
  referrerPolicies: number
  // Open shadow roots, as far as the DOM shows them.
  shadowRoots: number
  tag: string
}

test.beforeEach(async ({ page }) => {
  await page.setContent('<!doctype html><html><body></body></html>')
  await page.addScriptTag({ content: bundle })
})

// Prepares the mail, loads it into a same-origin iframe without scripts and
// describes what the browser parsed.
async function load(
  page: import('@playwright/test').Page,
  html: string
): Promise<Report> {
  return page.evaluate(async (mail) => {
    const prepare = (
      window as unknown as {
        prepareMailHtml: (
          html: string,
          options: { allowImages: boolean }
        ) => { _tag: 'Html'; srcdoc: string } | { _tag: 'Unsafe' }
      }
    ).prepareMailHtml
    const prepared = prepare(mail, { allowImages: true })
    const empty = {
      badLinks: [],
      forbidden: [],
      metas: [],
      otherReferences: [],
      referrerPolicies: 0,
      shadowRoots: 0
    }

    if (prepared._tag !== 'Html') {
      return { ...empty, tag: prepared._tag }
    }

    const frame = document.createElement('iframe')
    const loaded = new Promise((resolve) => {
      frame.addEventListener('load', resolve, { once: true })
    })

    // Same origin, so the test can read the document; still no scripts.
    frame.setAttribute('sandbox', 'allow-same-origin')
    frame.srcdoc = prepared.srcdoc
    document.body.append(frame)
    await loaded

    const content = frame.contentDocument

    if (content === null) {
      return { ...empty, tag: 'NoDocument' }
    }

    const elements = [...content.querySelectorAll('*')]
    const isSafeLink = (link: Element) => {
      const href = link.getAttribute('href') ?? ''
      let protocol = ''

      try {
        protocol = new URL(href).protocol
      } catch {
        return false
      }

      return (
        /^(https?:\/\/|mailto:)/i.test(href) &&
        ['http:', 'https:', 'mailto:'].includes(protocol) &&
        link.getAttribute('target') === '_blank' &&
        link.getAttribute('rel') === 'noopener noreferrer'
      )
    }

    return {
      badLinks: [...content.querySelectorAll('a[href], area[href]')]
        .filter((link) => !isSafeLink(link))
        .map((link) => link.outerHTML),
      forbidden: elements
        .map((element) => element.localName)
        .filter((name) =>
          [
            'base',
            'embed',
            'form',
            'iframe',
            'math',
            'object',
            'script',
            'set',
            'svg',
            'template'
          ].includes(name)
        ),
      metas: [...content.querySelectorAll('meta')].map(
        (meta) =>
          meta.getAttribute('http-equiv') ?? meta.getAttribute('name') ?? ''
      ),
      otherReferences: elements
        .filter(
          (element) =>
            !['a', 'area', 'img'].includes(element.localName) &&
            (element.hasAttribute('href') || element.hasAttribute('src'))
        )
        .map((element) => element.outerHTML),
      referrerPolicies: content.querySelectorAll('[referrerpolicy]').length,
      shadowRoots: elements.filter((element) => element.shadowRoot !== null)
        .length,
      tag: 'Html'
    }
  }, html)
}

test('no payload leaves anything dangerous in the live iframe DOM', async ({
  page
}) => {
  const reports: Record<string, Report> = {}

  for (const [name, html] of Object.entries(payloads)) {
    reports[name] = await load(page, html)
  }

  const clean: Report = {
    badLinks: [],
    forbidden: [],
    metas: ['Content-Security-Policy', 'referrer'],
    otherReferences: [],
    referrerPolicies: 0,
    shadowRoots: 0,
    tag: 'Html'
  }

  expect(reports).toEqual(
    Object.fromEntries(Object.keys(payloads).map((name) => [name, clean]))
  )

  // Closed shadow roots do not show in the DOM. The DevTools protocol shows
  // every shadow root the parser attached, in every frame.
  const session = await page.context().newCDPSession(page)
  const { root } = (await session.send('DOM.getDocument', {
    depth: -1,
    pierce: true
  })) as { root: CdpNode }

  expect(authorShadowRoots(root)).toEqual([])
})

type CdpNode = {
  children?: CdpNode[]
  contentDocument?: CdpNode
  localName?: string
  shadowRoots?: { shadowRootType?: string }[]
}

// The hosts of shadow roots that came from the page, not the browser's own
// (user-agent) shadow roots of form controls and media.
function authorShadowRoots(node: CdpNode): string[] {
  const own = (node.shadowRoots ?? [])
    .filter((shadow) => shadow.shadowRootType !== 'user-agent')
    .map(() => node.localName ?? '')
  const nested = [
    ...(node.children ?? []),
    ...(node.contentDocument === undefined ? [] : [node.contentDocument]),
    ...((node.shadowRoots ?? []) as CdpNode[])
  ].flatMap(authorShadowRoots)

  return [...own, ...nested]
}

test('an Outlook style block wrapped in comment markers still styles the mail', async ({
  page
}) => {
  const html = [
    '<html><head><style><!--',
    'p.mail { color: rgb(255, 0, 0) }',
    '--></style></head><body><p class="mail">x</p></body></html>'
  ].join('\n')

  const color = await page.evaluate(async (mail) => {
    const prepare = (
      window as unknown as {
        prepareMailHtml: (
          html: string,
          options: { allowImages: boolean }
        ) => { _tag: 'Html'; srcdoc: string } | { _tag: 'Unsafe' }
      }
    ).prepareMailHtml
    const prepared = prepare(mail, { allowImages: false })

    if (prepared._tag !== 'Html') {
      return prepared._tag
    }

    const frame = document.createElement('iframe')
    const loaded = new Promise((resolve) => {
      frame.addEventListener('load', resolve, { once: true })
    })

    frame.setAttribute('sandbox', 'allow-same-origin')
    frame.srcdoc = prepared.srcdoc
    document.body.append(frame)
    await loaded

    const paragraph = frame.contentDocument?.querySelector('p.mail')

    return paragraph === null || paragraph === undefined
      ? 'missing'
      : getComputedStyle(paragraph).color
  }, html)

  expect(color).toEqual('rgb(255, 0, 0)')
})
