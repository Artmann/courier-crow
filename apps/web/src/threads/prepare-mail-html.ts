import DOMPurify, { type Config } from 'dompurify'

type Purifier = {
  isSupported: boolean
  sanitize: (dirty: string, config: Config) => string
}

// The sanitiser of the page. Tests run in happy-dom, whose node iterator skips
// nodes, so the test setup swaps in one that runs on jsdom.
let purifier: Purifier = DOMPurify

export function setPurifier(next: Purifier) {
  purifier = next
}

type PrepareOptions = {
  allowImages: boolean
}

type PreparedMail =
  | { _tag: 'Html'; blockedSomething: boolean; srcdoc: string }
  // The sanitiser could not reach a stable result. The caller shows the text.
  | { _tag: 'Unsafe' }

// The sandbox of the iframe a mail is shown in. allow-same-origin lets this app
// measure the mail; the mail itself can do nothing with it, because nothing in
// it runs. Never add allow-scripts: a script in the mail would then act as the
// reader. Never add allow-forms, allow-modals or allow-top-navigation either.
// allow-popups lets a click on a link open a tab, and
// allow-popups-to-escape-sandbox lets the page in it work normally.
export const mailSandbox = 'allow-popups allow-popups-to-escape-sandbox allow-same-origin'

const policyWithoutImages =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:"
const policyWithImages =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data: https:"

// The reader's own styles come first, so the sender's styles win where they
// set something. Except the height: a mail as tall as its frame would have no
// height of its own to measure.
const baseStyle =
  'body{margin:0;padding:12px;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;font-size:14px;line-height:1.5;color:#1b1f27;overflow-wrap:anywhere;display:flow-root}html,body{height:auto!important;min-height:0!important}img{max-width:100%;height:auto}'

// First pass. HTML only: no svg and no math, which are where the parser of
// the iframe and ours disagree most. Nothing that can navigate, load or hide a
// tree (template with a shadow root) stays.
const purifyConfig = {
  FORBID_ATTR: [
    'shadowrootclonable',
    'shadowrootdelegatesfocus',
    'shadowrootmode',
    'shadowrootserializable'
  ],
  FORBID_TAGS: [
    'audio',
    'base',
    'button',
    'embed',
    'form',
    'frame',
    'frameset',
    'iframe',
    'input',
    'link',
    'math',
    'meta',
    'object',
    'script',
    'select',
    'source',
    'svg',
    'template',
    'textarea',
    'track',
    'video'
  ],
  USE_PROFILES: { html: true },
  WHOLE_DOCUMENT: true
}

const remoteStyleReference = /url\(|image-set\(|@import/i
const urlInStyle = /url\(([^)]*)\)/gi
const imageSetInStyle = /image-set\([^;}]*/gi
const importInStyle = /@import[^;]*;?/gi

// An absolute address, read the way the browser reads it, or null. The
// original text must start with the scheme, so a value that the browser would
// read as a relative path (`https:/x`, `ht tps://x`) never passes. The
// address the checks saw is the one that is written back.
function absoluteUrl(
  value: string,
  schemes: readonly ('http' | 'https' | 'mailto')[]
): string | null {
  const trimmed = value.trim()
  const start =
    schemes.includes('http') || schemes.includes('https')
      ? /^(https?):\/\//i
      : /^mailto:/i

  const isWeb = start.test(trimmed)
  const isMail = schemes.includes('mailto') && /^mailto:/i.test(trimmed)

  if (!isWeb && !isMail) {
    return null
  }

  try {
    const url = new URL(trimmed)
    const scheme = url.protocol.slice(0, -1)

    return schemes.some((allowed) => allowed === scheme) ? url.href : null
  } catch {
    return null
  }
}

// The address of an image on the internet, or null. An image from this app's
// own address would be asked for with the reader's session, so it is left out.
function imageUrl(value: string): string | null {
  const address = absoluteUrl(value, ['https'])

  return address === null || new URL(address).host === window.location.host ? null : address
}

function isDataImage(value: string): boolean {
  return /^data:image\//i.test(value.trim())
}

// Blanks the remote parts of a piece of CSS. Null when it has a backslash: a
// CSS escape can spell url( or @import, so such CSS cannot be read safely.
function blankStyle(
  css: string,
  allowImages: boolean
): { blanked: boolean; css: string } | null {
  if (css.includes('\\')) {
    return null
  }

  let blanked = false

  const result = css
    .replaceAll(importInStyle, () => {
      blanked = true

      return ''
    })
    .replaceAll(imageSetInStyle, () => {
      blanked = true

      return 'none'
    })
    .replaceAll(urlInStyle, (match, inner: string) => {
      const address = inner.trim().replaceAll(/^['"]|['"]$/g, '')

      if (isDataImage(address)) {
        return match
      }

      if (allowImages && imageUrl(address) !== null) {
        return match
      }

      blanked = true

      return 'none'
    })

  return { blanked, css: result }
}

// Runs the sanitiser until the output stops changing: the output is parsed
// again, exactly as the iframe will parse it, and sanitised again. Null when
// it never settles.
export function settle(
  input: string,
  step: (html: string) => string
): string | null {
  const first = step(input)
  const second = step(first)

  if (second === first) {
    return second
  }

  const third = step(second)

  return third === second ? third : null
}

// Outlook and many newsletters wrap the rules of a <style> block in <!-- and
// -->, an old trick for mail programs that did not know CSS. DOMPurify drops
// a style whose text looks like markup, so the markers go first. A block that
// still holds a < after that is not plain CSS and is dropped.
function unwrapStyleComments(html: string): string {
  const document = new DOMParser().parseFromString(html, 'text/html')
  const styles = [...document.querySelectorAll('style')]

  if (styles.length === 0) {
    return html
  }

  for (const element of styles) {
    const css = element.textContent.replaceAll('<!--', '').replaceAll('-->', '')

    if (css.includes('<')) {
      element.remove()
    } else {
      element.textContent = css
    }
  }

  return `<!doctype html>${document.documentElement.outerHTML}`
}

// One full run of both passes. Returns the document as text, without the
// parts that are added at the end.
function sanitise(
  html: string,
  allowImages: boolean,
  block: () => void
): string {
  const purified = purifier.sanitize(unwrapStyleComments(html), purifyConfig)
  const document = new DOMParser().parseFromString(purified, 'text/html')

  // Whatever the first pass let through that can still load or navigate.
  for (const element of document.querySelectorAll(
    'base, embed, frame, frameset, iframe, link, meta, object, script, svg, math, template, track'
  )) {
    element.remove()
  }

  for (const element of document.querySelectorAll('*')) {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase()

      if (
        name.startsWith('on') ||
        name === 'referrerpolicy' ||
        name.startsWith('shadowroot')
      ) {
        element.removeAttribute(attribute.name)
      }
    }
  }

  for (const element of document.querySelectorAll('[action], [formaction]')) {
    element.removeAttribute('action')
    element.removeAttribute('formaction')
  }

  // Only real web and mail links stay, written the way the browser reads them.
  for (const element of document.querySelectorAll('a, area')) {
    for (const name of ['href', 'xlink:href']) {
      const value = element.getAttribute(name)

      if (value === null) {
        continue
      }

      const address = absoluteUrl(value, ['http', 'https', 'mailto'])

      if (address === null) {
        element.removeAttribute(name)
      } else {
        element.setAttribute(name, address)
      }
    }

    element.removeAttribute('download')
    element.removeAttribute('ping')
    element.setAttribute('target', '_blank')
    element.setAttribute('rel', 'noopener noreferrer')
  }

  for (const element of document.querySelectorAll('img')) {
    const source = element.getAttribute('src')
    const sourceList = element.getAttribute('srcset')

    // An image that loads later would make the mail taller than its frame.
    element.removeAttribute('loading')

    if (sourceList !== null) {
      element.removeAttribute('srcset')

      if (/(?:https?:)?\/\//i.test(sourceList) && !allowImages) {
        block()
      }
    }

    if (source === null) {
      continue
    }

    if (isDataImage(source)) {
      element.setAttribute('src', source.trim())

      continue
    }

    const address = imageUrl(source)

    if (address === null) {
      element.removeAttribute('src')
    } else if (allowImages) {
      element.setAttribute('src', address)
    } else {
      element.removeAttribute('src')
      block()
    }
  }

  for (const element of document.querySelectorAll('source[srcset]')) {
    element.removeAttribute('srcset')
    block()
  }

  for (const element of document.querySelectorAll('[background]')) {
    const source = element.getAttribute('background') ?? ''

    element.removeAttribute('background')

    if (/^\s*(?:https?:)?\/\//i.test(source) && !allowImages) {
      block()
    }
  }

  for (const element of document.querySelectorAll('[style]')) {
    const value = element.getAttribute('style') ?? ''

    if (!remoteStyleReference.test(value) && !value.includes('\\')) {
      continue
    }

    const result = blankStyle(value, allowImages)

    if (result === null || result.blanked) {
      element.removeAttribute('style')

      if (!allowImages) {
        block()
      }
    }
  }

  for (const element of document.querySelectorAll('style')) {
    const result = blankStyle(element.textContent, allowImages)

    if (result === null) {
      element.remove()
      block()
    } else if (result.blanked) {
      element.textContent = result.css

      if (!allowImages) {
        block()
      }
    }
  }

  return `<!doctype html>${document.documentElement.outerHTML}`
}

// Prepares the HTML of a received message to be shown in a sandboxed iframe.
// The parent does the work, because the iframe runs no scripts. Remote images
// and other remote content are blocked until the reader allows images, and the
// policy inside the document repeats that as a second line of defence.
export function prepareMailHtml(
  html: string,
  options: PrepareOptions
): PreparedMail {
  if (!purifier.isSupported) {
    return { _tag: 'Unsafe' }
  }

  let blockedSomething = false
  let isFirstRun = true

  let settled: string | null

  try {
    settled = settle(html, (current) => {
      // Only the mail as it was sent can have something blocked. Later runs
      // read what the first run left.
      const isFirst = isFirstRun

      isFirstRun = false

      return sanitise(current, options.allowImages, () => {
        if (isFirst) {
          blockedSomething = true
        }
      })
    })
  } catch {
    return { _tag: 'Unsafe' }
  }

  if (settled === null) {
    return { _tag: 'Unsafe' }
  }

  const document = new DOMParser().parseFromString(settled, 'text/html')

  const policy = document.createElement('meta')

  policy.setAttribute('http-equiv', 'Content-Security-Policy')
  policy.setAttribute(
    'content',
    options.allowImages ? policyWithImages : policyWithoutImages
  )

  // A srcdoc document sends the address of this app as referrer to anything
  // it loads. The mail must not be able to change that.
  const referrer = document.createElement('meta')

  referrer.setAttribute('name', 'referrer')
  referrer.setAttribute('content', 'no-referrer')

  const style = document.createElement('style')

  style.textContent = baseStyle

  document.head.prepend(policy, referrer, style)

  return {
    _tag: 'Html',
    blockedSomething,
    srcdoc: `<!doctype html>${document.documentElement.outerHTML}`
  }
}
