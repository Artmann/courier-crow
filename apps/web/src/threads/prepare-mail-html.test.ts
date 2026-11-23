import { describe, expect, it } from 'bun:test'

import { prepareMailHtml } from './prepare-mail-html'

function prepare(html: string, allowImages = false) {
  const result = prepareMailHtml(html, { allowImages })
  const document = new DOMParser().parseFromString(result.srcdoc, 'text/html')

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

  it('removes protocol-relative image sources', () => {
    const { blockedSomething, document } = prepare('<img src="//tracker.test/p.gif">')

    expect(blockedSomething).toEqual(true)
    expect(document.querySelector('img')?.hasAttribute('src')).toEqual(false)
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

  it('removes srcset from images and sources', () => {
    const { blockedSomething, document } = prepare(
      '<picture><source srcset="https://a.test/1.png 1x, https://a.test/2.png 2x"><img srcset="https://a.test/1.png 1x" src="data:image/gif;base64,R0lGOD"></picture>'
    )

    expect(blockedSomething).toEqual(true)
    expect(document.querySelector('source')?.hasAttribute('srcset')).toEqual(false)
    expect(document.querySelector('img')?.hasAttribute('srcset')).toEqual(false)
  })

  it('removes the sources of video, audio and image inputs', () => {
    const { blockedSomething, document } = prepare(
      '<video src="https://a.test/v.mp4" poster="https://a.test/p.png"></video><audio src="https://a.test/a.mp3"></audio><input type="image" src="https://a.test/i.png">'
    )

    expect(blockedSomething).toEqual(true)
    expect(document.querySelector('video')?.hasAttribute('src')).toEqual(false)
    expect(document.querySelector('video')?.hasAttribute('poster')).toEqual(false)
    expect(document.querySelector('audio')?.hasAttribute('src')).toEqual(false)
    expect(document.querySelector('input')?.hasAttribute('src')).toEqual(false)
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

  it('removes style elements that reference remote URLs', () => {
    const { blockedSomething, document } = prepare(
      '<style>@import url("https://a.test/x.css"); p { color: red }</style><style>p { color: blue }</style><p>x</p>'
    )

    const styles = [...document.querySelectorAll('style')].map(
      (element) => element.textContent
    )

    expect(blockedSomething).toEqual(true)
    expect(styles.some((text) => text.includes('a.test'))).toEqual(false)
    expect(styles.some((text) => text.includes('color: blue'))).toEqual(true)
  })

  it('removes link elements', () => {
    const { document } = prepare(
      '<link rel="preload" as="style" href="https://a.test/x.css"><p>x</p>'
    )

    expect(document.querySelector('link')).toBeNull()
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

  it('removes base elements', () => {
    const { document } = prepare('<base href="https://evil.test/"><a href="/x">x</a>')

    expect(document.querySelector('base')).toBeNull()
  })

  it('removes object, embed and iframe elements', () => {
    const { document } = prepare(
      '<object data="https://a.test/x"></object><embed src="https://a.test/y"><iframe title="x"></iframe><p>x</p>'
    )

    expect(document.querySelector('object')).toBeNull()
    expect(document.querySelector('embed')).toBeNull()
    expect(document.querySelector('iframe')).toBeNull()
  })

  it('removes javascript links', () => {
    const { document } = prepare(
      '<a href="javascript:alert(1)">a</a><a href="  JaVaScRiPt:alert(2)">b</a><a href="https://ok.test">c</a>'
    )

    const links = [...document.querySelectorAll('a')]

    expect(links[0]?.hasAttribute('href')).toEqual(false)
    expect(links[1]?.hasAttribute('href')).toEqual(false)
    expect(links[2]?.getAttribute('href')).toEqual('https://ok.test')
  })

  it('opens links in a new tab without an opener', () => {
    const { document } = prepare('<a href="https://ok.test">c</a>')

    expect(document.querySelector('a')?.getAttribute('target')).toEqual('_blank')
    expect(document.querySelector('a')?.getAttribute('rel')).toEqual(
      'noopener noreferrer'
    )
  })

  it('removes the action of a form', () => {
    const { document } = prepare(
      '<form action="https://evil.test/collect" method="post"><button formaction="https://evil.test/x">Go</button></form>'
    )

    expect(document.querySelector('form')?.hasAttribute('action')).toEqual(false)
    expect(document.querySelector('button')?.hasAttribute('formaction')).toEqual(false)
  })

  it('adds a content security policy that blocks remote images', () => {
    const { document } = prepare('<p>x</p>')

    const policy = document
      .querySelector('meta[http-equiv="Content-Security-Policy"]')
      ?.getAttribute('content')

    expect(policy).toEqual(
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:"
    )
  })

  it('keeps remote images and allows https images in the policy once images are allowed', () => {
    const { blockedSomething, document } = prepare(
      '<img src="https://a.test/logo.png"><div style="background: url(https://a.test/bg.png)">x</div>',
      true
    )

    const policy = document
      .querySelector('meta[http-equiv="Content-Security-Policy"]')
      ?.getAttribute('content')

    expect(blockedSomething).toEqual(false)
    expect(document.querySelector('img')?.getAttribute('src')).toEqual(
      'https://a.test/logo.png'
    )
    expect(document.querySelector('div')?.hasAttribute('style')).toEqual(true)
    expect(policy).toEqual(
      "default-src 'none'; style-src 'unsafe-inline'; img-src data: https:"
    )
  })

  it('keeps the policy in the document the sender sent a policy of their own with', () => {
    const { document } = prepare(
      '<meta http-equiv="Content-Security-Policy" content="default-src *"><p>x</p>'
    )

    const policies = [
      ...document.querySelectorAll('meta[http-equiv="Content-Security-Policy"]')
    ].map((element) => element.getAttribute('content'))

    expect(policies).toEqual([
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:"
    ])
  })

  it('keeps the text and the markup of the message', () => {
    const { document } = prepare(
      '<h1>Your payout</h1><p>Hi <b>Sam</b>, <a href="https://ok.test">see it</a>.</p>'
    )

    expect(document.querySelector('h1')?.textContent).toEqual('Your payout')
    expect(document.querySelector('b')?.textContent).toEqual('Sam')
  })

  it('puts the content security policy first and the referrer policy second', () => {
    const { document } = prepare('<meta name="referrer" content="unsafe-url"><p>x</p>')

    const [first, second] = [...document.head.children]

    expect(first?.getAttribute('http-equiv')).toEqual('Content-Security-Policy')
    expect(second?.getAttribute('name')).toEqual('referrer')
    expect(second?.getAttribute('content')).toEqual('no-referrer')
    expect(document.querySelectorAll('meta[name="referrer"]')).toHaveLength(1)
  })

  it('removes referrerpolicy attributes', () => {
    const { document } = prepare(
      '<img referrerpolicy="unsafe-url" src="data:image/gif;base64,R0lGOD"><a href="https://a.test" referrerpolicy="unsafe-url">a</a>',
      true
    )

    expect(document.querySelector('[referrerpolicy]')).toBeNull()
  })
})

describe('prepareMailHtml links', () => {
  function hrefs(html: string): (string | null)[] {
    return [...prepare(html).document.querySelectorAll('a')].map((link) =>
      link.getAttribute('href')
    )
  }

  it('keeps http, https and mailto links only', () => {
    expect(
      hrefs(
        [
          '<a href="http://a.test/x">1</a>',
          '<a href="https://a.test/x">2</a>',
          '<a href="mailto:sam@lee.co">3</a>',
          '<a href="data:text/html,<p>x</p>">4</a>',
          '<a href="javascript:alert(1)">5</a>',
          '<a href="vbscript:msgbox(1)">6</a>',
          '<a href="/relative/path">7</a>',
          '<a href="//host.test/x">8</a>',
          '<a href="page.html">9</a>',
          '<a href="  JAVA\tSCRIPT:alert(1)">10</a>'
        ].join('')
      )
    ).toEqual([
      'http://a.test/x',
      'https://a.test/x',
      'mailto:sam@lee.co',
      null,
      null,
      null,
      null,
      null,
      null,
      null
    ])
  })

  it('removes xlink:href that is not an allowed link', () => {
    const { document } = prepare(
      '<svg><a xlink:href="javascript:alert(1)"><text>x</text></a><a xlink:href="https://a.test/ok"><text>y</text></a></svg>'
    )

    const links = [...document.querySelectorAll('a')]

    expect(links[0]?.getAttribute('xlink:href')).toBeNull()
    expect(links[1]?.getAttribute('xlink:href')).toEqual('https://a.test/ok')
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

  it('opens every link, also an svg link, in a new tab without an opener', () => {
    const { document } = prepare(
      '<a href="https://a.test">a</a><a>no href</a><map><area href="https://a.test"></map><svg><a xlink:href="https://a.test"><text>x</text></a></svg>'
    )

    const elements = [...document.querySelectorAll('a, area')]

    expect(elements).toHaveLength(4)

    for (const element of elements) {
      expect(element.getAttribute('target')).toEqual('_blank')
      expect(element.getAttribute('rel')).toEqual('noopener noreferrer')
    }
  })
})

describe('prepareMailHtml more remote content', () => {
  it('removes track, frame and frameset elements', () => {
    const { document } = prepare(
      '<video><track src="https://a.test/t.vtt"></video><frameset><frame src="https://a.test/f"></frameset>'
    )

    expect(document.querySelector('track')).toBeNull()
    expect(document.querySelector('frame')).toBeNull()
    expect(document.querySelector('frameset')).toBeNull()
  })

  it('removes remote references of svg image, use and feImage', () => {
    const { blockedSomething, document } = prepare(
      '<svg><image href="https://a.test/i.png"></image><image xlink:href="https://a.test/j.png"></image><use href="https://a.test/s.svg#a"></use><filter><feImage href="https://a.test/k.png"></feImage></filter></svg>'
    )

    expect(blockedSomething).toEqual(true)
    expect(document.querySelectorAll('[href], [xlink\\:href]')).toHaveLength(0)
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
      '<style>@import url("https://a.test/x.css"); p { color: red; background: url(https://a.test/bg.png) } .logo { background: url(data:image/gif;base64,R0lGOD) } .set { background: image-set("https://a.test/a.png" 1x); color: blue }</style><p>x</p>'
    )

    const css = [...document.querySelectorAll('style')]
      .map((element) => element.textContent)
      .join('\n')

    expect(blockedSomething).toEqual(true)
    expect(css).not.toContain('a.test')
    expect(css).toContain('color: red')
    expect(css).toContain('data:image/gif')
    expect(css).toContain('color: blue')
  })
})
