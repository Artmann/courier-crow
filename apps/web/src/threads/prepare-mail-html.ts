type PrepareOptions = {
  allowImages: boolean
}

type PreparedMail = {
  blockedSomething: boolean
  srcdoc: string
}

const policyWithoutImages =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:"
const policyWithImages =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data: https:"

// The reader's own styles come first, so the sender's styles win where they
// set something.
const baseStyle =
  'body{margin:0;padding:12px;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;font-size:14px;line-height:1.5;color:#1b1f27;overflow-wrap:anywhere}img{max-width:100%;height:auto}'

// Elements that can load something or leave the page by themselves, however
// the sandbox is set.
const removedElements =
  'base, embed, frame, frameset, iframe, link, object, script, track'

const imageElements = 'img, source, video, audio'
const svgImageElements = 'image, feImage'

const allowedLinkProtocols = new Set(['http:', 'https:', 'mailto:'])

const remoteAddress = /^\s*(?:https?:)?\/\//i
const remoteAddressInList = /(?:https?:)?\/\//i

// In a value that sets a style: a url() that is not a data URL, image-set(),
// @import, or a backslash (a CSS escape can spell any of those).
const remoteStyleReference = /url\(\s*(?!['"]?\s*data:)|image-set\(|@import|\\/i

const remoteUrl = /url\(\s*(?!['"]?\s*data:)[^)]*\)/gi
const remoteImageSet = /image-set\([^;}]*/gi
const remoteImport = /@import[^;]*;?/gi

// Browsers ignore whitespace and control characters inside a scheme.
function withoutControlCharacters(value: string): string {
  return [...value].filter((character) => character.charCodeAt(0) > 32).join('')
}

function isAllowedLink(value: string): boolean {
  try {
    return allowedLinkProtocols.has(
      new URL(withoutControlCharacters(value)).protocol
    )
  } catch {
    return false
  }
}

// Blanks the remote parts of the text of a style element. Null when the text
// has a CSS escape: that cannot be read safely, so the block goes.
function blankRemoteStyle(
  css: string
): { blocked: boolean; css: string } | null {
  if (css.includes('\\')) {
    return null
  }

  const blanked = css
    .replaceAll(remoteImport, '')
    .replaceAll(remoteImageSet, 'none')
    .replaceAll(remoteUrl, 'none')

  return { blocked: blanked !== css, css: blanked }
}

// Prepares the HTML of a received message to be shown in a sandboxed iframe.
// The parent does the work, because the iframe runs no scripts. Remote images
// and other remote content are blocked until the reader allows images, and the
// policy inside the document repeats that as a second line of defence.
export function prepareMailHtml(
  html: string,
  options: PrepareOptions
): PreparedMail {
  const document = new DOMParser().parseFromString(html, 'text/html')
  let blockedSomething = false

  function block() {
    blockedSomething = true
  }

  for (const element of document.querySelectorAll(removedElements)) {
    element.remove()
  }

  for (const element of document.querySelectorAll('meta')) {
    if (
      element.hasAttribute('http-equiv') ||
      element.getAttribute('name')?.toLowerCase() === 'referrer'
    ) {
      element.remove()
    }
  }

  for (const element of document.querySelectorAll('*')) {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase()

      if (name.startsWith('on') || name === 'referrerpolicy') {
        element.removeAttribute(attribute.name)
      }
    }
  }

  for (const element of document.querySelectorAll('form')) {
    element.removeAttribute('action')
  }

  for (const element of document.querySelectorAll('[formaction]')) {
    element.removeAttribute('formaction')
  }

  // Only real web and mail links stay. Relative and scheme-less addresses
  // would resolve against the address of this app.
  for (const element of document.querySelectorAll('a, area')) {
    for (const name of ['href', 'xlink:href']) {
      const value = element.getAttribute(name)

      if (value !== null && !isAllowedLink(value)) {
        element.removeAttribute(name)
      }
    }

    element.removeAttribute('download')
    element.removeAttribute('ping')
    element.setAttribute('target', '_blank')
    element.setAttribute('rel', 'noopener noreferrer')
  }

  for (const element of document.querySelectorAll('use')) {
    const value = element.getAttribute('href') ?? element.getAttribute('xlink:href')

    if (value !== null && !value.trim().startsWith('#')) {
      element.removeAttribute('href')
      element.removeAttribute('xlink:href')
    }
  }

  if (!options.allowImages) {
    for (const element of document.querySelectorAll(imageElements)) {
      const source = element.getAttribute('src')
      const sourceList = element.getAttribute('srcset')
      const poster = element.getAttribute('poster')

      if (source !== null && !/^\s*data:/i.test(source)) {
        element.removeAttribute('src')

        if (remoteAddress.test(source)) {
          block()
        }
      }

      if (sourceList !== null) {
        element.removeAttribute('srcset')

        if (remoteAddressInList.test(sourceList)) {
          block()
        }
      }

      if (poster !== null) {
        element.removeAttribute('poster')

        if (remoteAddress.test(poster)) {
          block()
        }
      }
    }

    for (const element of document.querySelectorAll(svgImageElements)) {
      for (const name of ['href', 'xlink:href']) {
        const value = element.getAttribute(name)

        if (value !== null && !/^\s*data:/i.test(value)) {
          element.removeAttribute(name)

          if (remoteAddress.test(value)) {
            block()
          }
        }
      }
    }

    for (const element of document.querySelectorAll('input')) {
      const source = element.getAttribute('src')

      if (element.type.toLowerCase() === 'image' && source !== null) {
        element.removeAttribute('src')

        if (remoteAddress.test(source)) {
          block()
        }
      }
    }

    for (const element of document.querySelectorAll('[background]')) {
      const source = element.getAttribute('background') ?? ''

      element.removeAttribute('background')

      if (remoteAddress.test(source)) {
        block()
      }
    }

    for (const element of document.querySelectorAll('[style]')) {
      if (remoteStyleReference.test(element.getAttribute('style') ?? '')) {
        element.removeAttribute('style')
        block()
      }
    }

    for (const element of document.querySelectorAll('style')) {
      const result = blankRemoteStyle(element.textContent)

      if (result === null) {
        element.remove()
        block()
      } else if (result.blocked) {
        element.textContent = result.css
        block()
      }
    }
  }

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
    blockedSomething,
    srcdoc: `<!doctype html>${document.documentElement.outerHTML}`
  }
}
