import { describe, expect, it } from 'bun:test'

import { prepareMailHtml, settle } from './prepare-mail-html'

const policyWithoutImages =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:"
const policyWithImages =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data: https:"

function parse(srcdoc: string): Document {
  return new DOMParser().parseFromString(srcdoc, 'text/html')
}

// Checks what must hold for every prepared message, however it was written:
// nothing that the iframe's parser could turn into a hidden tree, no meta
// other than ours, and no link or form target that is not a web or mail link.
function expectSafe(document: Document, srcdoc: string) {
  expect(document.querySelector('template')).toBeNull()
  expect(document.querySelector('svg')).toBeNull()
  expect(document.querySelector('math')).toBeNull()
  expect(srcdoc).not.toContain('shadowroot')

  const metas = [...document.querySelectorAll('meta')].map((element) =>
    element.getAttribute('http-equiv') ?? element.getAttribute('name')
  )

  expect(metas).toEqual(['Content-Security-Policy', 'referrer'])

  for (const element of document.querySelectorAll('[href], [xlink\\:href]')) {
    const value =
      element.getAttribute('href') ?? element.getAttribute('xlink:href') ?? ''

    expect(/^(https?:\/\/|mailto:)/i.test(value)).toEqual(true)
  }

  expect(document.querySelector('[referrerpolicy]')).toBeNull()
  expect(document.querySelector('base')).toBeNull()
  expect(document.querySelector('[action], [formaction]')).toBeNull()

  for (const element of document.querySelectorAll('a, area')) {
    expect(element.getAttribute('target')).toEqual('_blank')
    expect(element.getAttribute('rel')).toEqual('noopener noreferrer')
  }
}

function prepare(html: string, allowImages = false) {
  const result = prepareMailHtml(html, { allowImages })

  if (result._tag !== 'Html') {
    throw new Error('The message was reported as unsafe.')
  }

  const document = parse(result.srcdoc)

  expectSafe(document, result.srcdoc)

  return { ...result, document }
}

describe('prepareMailHtml', () => {
  it('removes script elements', () => {
    const { blockedSomething, document, srcdoc } = prepare(
      '<p>Hello</p><script>alert(1)</script>'
    )

    expect(document.querySelector('script')).toBeNull()
    expect(srcdoc).not.toContain('alert(1)')
    expect(document.body.textContent).toContain('Hello')
    expect(blockedSomething).toEqual(false)
  })

  it('removes event handler attributes', () => {
    const { document } = prepare(
      '<img src="data:image/gif;base64,R0lGOD" onerror="alert(1)"><a href="https://a.test" onclick="x()">a</a>'
    )

    expect(document.querySelector('img')?.hasAttribute('onerror')).toEqual(false)
    expect(document.querySelector('a')?.hasAttribute('onclick')).toEqual(false)
  })

  it('removes the src of a remote image and reports it', () => {
    const { blockedSomething, document } = prepare(
      '<img alt="logo" src="https://tracker.test/pixel.gif">'
    )

    expect(blockedSomething).toEqual(true)
    expect(document.querySelector('img')?.hasAttribute('src')).toEqual(false)
    expect(document.querySelector('img')?.getAttribute('alt')).toEqual('logo')
  })

  it('keeps an image that is embedded as a data URL', () => {
    const { blockedSomething, document } = prepare(
      '<img src="data:image/gif;base64,R0lGOD">'
    )

    expect(blockedSomething).toEqual(false)
    expect(document.querySelector('img')?.getAttribute('src')).toEqual(
      'data:image/gif;base64,R0lGOD'
    )
  })

  it('removes the src of an image that is not an absolute https or data image URL', () => {
    const { blockedSomething, document } = prepare(
      [
        '<img id="relative" src="/api/me">',
        '<img id="scheme-less" src="//tracker.test/p.gif">',
        '<img id="http" src="http://tracker.test/p.gif">',
        '<img id="odd" src="https:/api/me">',
        '<img id="text" src="data:text/html,<p>x</p>">',
        '<img id="cid" src="cid:logo">'
      ].join(''),
      true
    )

    expect(blockedSomething).toEqual(false)

    for (const image of document.querySelectorAll('img')) {
      expect(image.hasAttribute('src')).toEqual(false)
    }
  })

  it('writes the normalised address of an allowed image back once images are allowed', () => {
    const { document } = prepare('<img src="  HTTPS://Tracker.test/a b.png ">', true)

    expect(document.querySelector('img')?.getAttribute('src')).toEqual(
      'https://tracker.test/a%20b.png'
    )
  })

  it('removes srcset', () => {
    const { blockedSomething, document } = prepare(
      '<picture><source srcset="https://a.test/1.png 1x"><img srcset="https://a.test/1.png 1x" src="data:image/gif;base64,R0lGOD"></picture>'
    )

    expect(blockedSomething).toEqual(true)
    expect(document.querySelector('[srcset]')).toBeNull()
  })

  it('removes video, audio, track, source and image inputs', () => {
    const { document } = prepare(
      '<video src="https://a.test/v.mp4" poster="https://a.test/p.png"><track src="https://a.test/t.vtt"></video><audio src="https://a.test/a.mp3"></audio><input type="image" src="https://a.test/i.png">'
    )

    for (const name of ['video', 'audio', 'track', 'source']) {
      expect(document.querySelector(name)).toBeNull()
    }

    expect(document.querySelector('[src]')).toBeNull()
  })

  it('removes background attributes', () => {
    const { blockedSomething, document } = prepare(
      '<table background="https://a.test/bg.png"><tr><td>x</td></tr></table>'
    )

    expect(blockedSomething).toEqual(true)
    expect(document.querySelector('table')?.hasAttribute('background')).toEqual(false)
  })

  it('removes inline styles that use url()', () => {
    const { blockedSomething, document } = prepare(
      '<div style="background: url(https://a.test/bg.png)">a</div><p style="color: red">b</p>'
    )

    expect(blockedSomething).toEqual(true)
    expect(document.querySelector('div')?.hasAttribute('style')).toEqual(false)
    expect(document.querySelector('p')?.getAttribute('style')).toEqual('color: red')
  })

  it('treats image-set() in an inline style as remote', () => {
    const { blockedSomething, document } = prepare(
      '<div style="background: image-set(\'https://a.test/a.png\' 1x)">x</div>'
    )

    expect(blockedSomething).toEqual(true)
    expect(document.querySelector('div')?.hasAttribute('style')).toEqual(false)
  })

  it('treats a CSS escape in a style as remote', () => {
    const { blockedSomething, document } = prepare(
      '<div style="background: \\75rl(https://a.test/a.png)">x</div><style>p { background: \\75 rl(https://a.test/b.png) }</style>'
    )

    expect(blockedSomething).toEqual(true)
    expect(document.querySelector('div')?.hasAttribute('style')).toEqual(false)
    expect(document.documentElement.outerHTML).not.toContain('b.png')
  })

  it('keeps a style block and blanks only its remote parts', () => {
    const { blockedSomething, document } = prepare(
      '<style>@import url("https://a.test/x.css"); p { color: red; background: url(https://a.test/bg.png) } .logo { background: url(data:image/gif;base64,R0lGOD) } .set { background: image-set("https://a.test/a.png" 1x); color: blue } .rel { background: url(/api/me) }</style><p>x</p>'
    )

    const css = [...document.querySelectorAll('style')]
      .map((element) => element.textContent)
      .join('\n')

    expect(blockedSomething).toEqual(true)
    expect(css).not.toContain('a.test')
    expect(css).not.toContain('/api/me')
    expect(css).toContain('color: red')
    expect(css).toContain('data:image/gif')
    expect(css).toContain('color: blue')
  })

  it('keeps an Outlook style block whose rules sit inside comment markers', () => {
    const outlook = [
      '<html xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">',
      '<head>',
      '<meta http-equiv="Content-Type" content="text/html; charset=utf-8">',
      '<style><!--',
      '/* Font Definitions */',
      '@font-face {font-family:Calibri;}',
      'p.MsoNormal, li.MsoNormal {margin:0cm; font-size:11.0pt; color:#1f497d;}',
      '--></style>',
      '</head>',
      '<body lang="EN-GB"><div class="WordSection1"><p class="MsoNormal">Hello</p></div></body>',
      '</html>'
    ].join('\r\n')
    const { document, srcdoc } = prepare(outlook)
    const css = [...document.querySelectorAll('style')]
      .map((element) => element.textContent)
      .join('\n')

    expect(css).toContain('p.MsoNormal, li.MsoNormal {margin:0cm; font-size:11.0pt; color:#1f497d;}')
    expect(css).not.toContain('<!--')
    expect(css).not.toContain('-->')
    expect(document.querySelector('p.MsoNormal')?.textContent).toEqual('Hello')
    // The fixed-point loop settles: preparing the output again changes nothing.
    expect(prepareMailHtml(srcdoc, { allowImages: false })._tag).toEqual('Html')
  })

  it('drops a style block that still holds a < after the comment markers are gone', () => {
    const { document } = prepare(
      '<head><style><!-- p { color: red } <img src=x> --></style></head><p>x</p>'
    )
    const css = [...document.querySelectorAll('style')]
      .map((element) => element.textContent)
      .join('\n')

    expect(css).not.toContain('color: red')
    expect(document.querySelector('img')).toBeNull()
  })

  it('keeps only https and data urls in a style once images are allowed', () => {
    const { document } = prepare(
      '<style>.a { background: url(https://a.test/a.png) } .b { background: url(/api/me) } .c { background: url(http://a.test/c.png) }</style>',
      true
    )

    const css = [...document.querySelectorAll('style')]
      .map((element) => element.textContent)
      .join('\n')

    expect(css).toContain('https://a.test/a.png')
    expect(css).not.toContain('/api/me')
    expect(css).not.toContain('http://a.test')
  })

  it('removes link, base, object, embed, iframe, frame and frameset', () => {
    const { document } = prepare(
      '<link rel="preload" as="style" href="https://a.test/x.css"><base href="https://evil.test/"><object data="https://a.test/x"></object><embed src="https://a.test/y"><iframe title="x"></iframe><frameset><frame src="https://a.test/f"></frameset><p>x</p>'
    )

    for (const name of ['link', 'base', 'object', 'embed', 'iframe', 'frame', 'frameset']) {
      expect(document.querySelector(name)).toBeNull()
    }
  })

  it('removes meta refresh', () => {
    const { document } = prepare(
      '<meta http-equiv="refresh" content="0; url=https://evil.test"><p>x</p>'
    )

    expect(
      [...document.querySelectorAll('meta')].some(
        (element) => element.getAttribute('http-equiv')?.toLowerCase() === 'refresh'
      )
    ).toEqual(false)
  })

  it('removes the action of a form and the controls that can submit it', () => {
    const { document } = prepare(
      '<form action="https://evil.test/collect" method="post"><button formaction="https://evil.test/x">Go</button><input name="a"></form><p>x</p>'
    )

    expect(document.querySelector('form')).toBeNull()
    expect(document.querySelector('button')).toBeNull()
    expect(document.querySelector('input')).toBeNull()
  })

  it('adds a content security policy that blocks remote images', () => {
    const { document } = prepare('<p>x</p>')

    expect(
      document
        .querySelector('meta[http-equiv="Content-Security-Policy"]')
        ?.getAttribute('content')
    ).toEqual(policyWithoutImages)
  })

  it('allows https images in the policy once images are allowed', () => {
    const { blockedSomething, document } = prepare(
      '<img src="https://a.test/logo.png">',
      true
    )

    expect(blockedSomething).toEqual(false)
    expect(document.querySelector('img')?.getAttribute('src')).toEqual(
      'https://a.test/logo.png'
    )
    expect(
      document
        .querySelector('meta[http-equiv="Content-Security-Policy"]')
        ?.getAttribute('content')
    ).toEqual(policyWithImages)
  })

  it('drops a policy and a referrer policy that the sender sent', () => {
    const { document } = prepare(
      '<meta http-equiv="Content-Security-Policy" content="default-src *"><meta name="referrer" content="unsafe-url"><p>x</p>'
    )

    const [first, second] = [...document.head.children]

    expect(first?.getAttribute('http-equiv')).toEqual('Content-Security-Policy')
    expect(first?.getAttribute('content')).toEqual(policyWithoutImages)
    expect(second?.getAttribute('name')).toEqual('referrer')
    expect(second?.getAttribute('content')).toEqual('no-referrer')
  })

  it('removes referrerpolicy attributes', () => {
    const { document } = prepare(
      '<img referrerpolicy="unsafe-url" src="data:image/gif;base64,R0lGOD"><a href="https://a.test" referrerpolicy="unsafe-url">a</a>',
      true
    )

    expect(document.querySelector('[referrerpolicy]')).toBeNull()
  })

  it('keeps the text and the markup of the message', () => {
    const { document } = prepare(
      '<h1>Your payout</h1><p>Hi <b>Sam</b>, <a href="https://ok.test">see it</a>.</p>'
    )

    expect(document.querySelector('h1')?.textContent).toEqual('Your payout')
    expect(document.querySelector('b')?.textContent).toEqual('Sam')
  })
})

describe('prepareMailHtml links', () => {
  function hrefs(html: string): (string | null)[] {
    return [...prepare(html).document.querySelectorAll('a')].map((link) =>
      link.getAttribute('href')
    )
  }

  const rejected = [
    'javascript:alert(1)',
    '  JAVA\tSCRIPT:alert(1)',
    'jav&#x09;ascript:alert(1)',
    'data:text/html,<p>x</p>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    '//host.test/x',
    '/api/me',
    '?x',
    '#frag',
    'page.html',
    'tel:+3112345',
    'blob:https://a.test/1',
    'about:blank',
    'https:/api/me',
    'https:../../../api/me',
    'https:x',
    'ht tps://x',
    'http\u0001s://x',
    'mailto :x',
    ' \u0001https://a.test',
    'http:'
  ]

  it('removes the href of every address that is not an absolute http, https or mailto link', () => {
    for (const value of rejected) {
      const attribute = value.replaceAll('"', '&quot;')

      expect(hrefs(`<a href="${attribute}">x</a>`)).toEqual([null])
    }
  })

  it('keeps web and mail links and writes the normalised address back', () => {
    expect(
      hrefs(
        [
          '<a href="https://ok.example">1</a>',
          '<a href="mailto:a@b.c">2</a>',
          '<a href="HTTPS://OK.example/Path">3</a>',
          '<a href="  http://ok.example/a b  ">4</a>'
        ].join('')
      )
    ).toEqual([
      'https://ok.example/',
      'mailto:a@b.c',
      'https://ok.example/Path',
      'http://ok.example/a%20b'
    ])
  })

  it('keeps the text of a link that lost its address', () => {
    expect(prepare('<a href="/api/me">Open</a>').document.querySelector('a')?.textContent).toEqual(
      'Open'
    )
  })

  it('removes ping, download and referrerpolicy from links', () => {
    const { document } = prepare(
      '<a href="https://a.test" ping="https://t.test/p" download="x" referrerpolicy="unsafe-url">a</a>'
    )

    const link = document.querySelector('a')

    expect(link?.hasAttribute('ping')).toEqual(false)
    expect(link?.hasAttribute('download')).toEqual(false)
    expect(link?.hasAttribute('referrerpolicy')).toEqual(false)
  })

  it('opens every link in a new tab without an opener', () => {
    const { document } = prepare(
      '<a href="https://a.test">a</a><a>no href</a><map name="m"><area href="https://a.test" target="_self" rel="opener"></map>'
    )

    expect(document.querySelectorAll('a, area')).toHaveLength(3)
  })
})

describe('prepareMailHtml bypasses', () => {
  it('does not let the browser resolve a malformed address against the app', () => {
    const { document } = prepare(
      '<a href="https:/api/me">1</a><a href="https:../../../api/me">2</a><a href="ht tps://x">3</a><a href="http&#x01;s://x">4</a><a href="mailto :x">5</a>'
    )

    for (const link of document.querySelectorAll('a')) {
      expect(link.hasAttribute('href')).toEqual(false)
    }
  })

  it('removes SMIL that changes a link after it was checked', () => {
    const { document, srcdoc } = prepare(
      '<svg><a href="https://ok.example"><set attributeName="href" to="/api/me"/><set attributeName="target" to="_self"/><text>x</text></a></svg><p>after</p>'
    )

    expect(document.querySelector('[attributeName], set, animate')).toBeNull()
    expect(srcdoc).not.toContain('/api/me')
    expect(document.body.textContent).toContain('after')
  })

  it('does not hide anything in a declarative shadow root', () => {
    const { document, srcdoc } = prepare(
      '<div><template shadowrootmode="open"><a href="javascript:alert(1)" target="_self" rel="opener">x</a><img referrerpolicy="unsafe-url" src="https://t.test/a.png"><meta name="referrer" content="unsafe-url"><base href="https://evil.test/"></template></div><p>after</p>'
    )

    expect(srcdoc).not.toContain('javascript:')
    expect(srcdoc).not.toContain('unsafe-url')
    expect(srcdoc).not.toContain('evil.test')
    expect(srcdoc).not.toContain('t.test')
    expect(document.body.textContent).toContain('after')
  })

  it('survives the namespace confusion payload', () => {
    const payload =
      '<form><math><mtext></form><form><mglyph><style></math><a href=javascript:alert(1) target=_self rel=opener>x</a><meta name=referrer content=unsafe-url>'
    const result = prepareMailHtml(payload, { allowImages: false })

    if (result._tag === 'Unsafe') {
      return
    }

    const document = parse(result.srcdoc)

    expectSafe(document, result.srcdoc)
    expect(result.srcdoc).not.toContain('javascript:')
    expect(result.srcdoc).not.toContain('unsafe-url')
  })

  it('removes MathML and its href', () => {
    const { document, srcdoc } = prepare(
      '<math href="javascript:alert(1)"><mi xlink:href="/api/me">x</mi></math><p>after</p>'
    )

    expect(document.querySelector('math')).toBeNull()
    expect(srcdoc).not.toContain('javascript:')
    expect(srcdoc).not.toContain('/api/me')
  })

  it('removes svg and its links', () => {
    const { document, srcdoc } = prepare(
      '<svg><a xlink:href="javascript:alert(1)"><text>x</text></a><image href="https://t.test/i.png"></image><use href="https://t.test/s.svg#a"></use></svg><p>after</p>'
    )

    expect(document.querySelector('svg')).toBeNull()
    expect(srcdoc).not.toContain('t.test')
    expect(srcdoc).not.toContain('javascript:')
  })
})

describe('settle', () => {
  it('returns the result once a second run changes nothing', () => {
    const steps: string[] = []

    const result = settle('<b>x</b>', (html) => {
      steps.push(html)

      return html.replace('<b>', '<i>').replace('</b>', '</i>')
    })

    expect(result).toEqual('<i>x</i>')
    expect(steps).toEqual(['<b>x</b>', '<i>x</i>'])
  })

  it('runs once more when the second run still changed something', () => {
    const result = settle('a', (html) => (html.length < 3 ? `${html}a` : html))

    expect(result).toEqual('aaa')
  })

  it('gives up when the output keeps changing', () => {
    let count = 0

    expect(settle('a', () => `a${(count += 1)}`)).toBeNull()
  })
})
