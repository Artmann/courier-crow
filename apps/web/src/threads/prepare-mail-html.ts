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
const removedElements = 'base, embed, iframe, link, object, script'

const imageElements = 'img, source, video, audio'

// Browsers ignore whitespace and control characters before the scheme.
function isScriptAddress(address: string): boolean {
  const cleaned = [...address]
    .filter((character) => character.charCodeAt(0) > 32)
    .join('')

  return /^javascript:/i.test(cleaned)
}

const remoteAddress = /^\s*(?:https?:)?\/\//i
const remoteAddressInList = /(?:https?:)?\/\//i
const remoteStyleReference = /url\(\s*['"]?\s*(?!data:)|@import/i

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
    if (element.hasAttribute('http-equiv')) {
      element.remove()
    }
  }

  for (const element of document.querySelectorAll('*')) {
    for (const attribute of [...element.attributes]) {
      if (attribute.name.toLowerCase().startsWith('on')) {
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

  for (const element of document.querySelectorAll('a, area')) {
    const address = element.getAttribute('href')

    if (address !== null && isScriptAddress(address)) {
      element.removeAttribute('href')
    }

    if (element.hasAttribute('href')) {
      element.setAttribute('target', '_blank')
      element.setAttribute('rel', 'noopener noreferrer')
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
      if (remoteStyleReference.test(element.textContent)) {
        element.remove()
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

  const style = document.createElement('style')

  style.textContent = baseStyle

  document.head.prepend(policy, style)

  return {
    blockedSomething,
    srcdoc: `<!doctype html>${document.documentElement.outerHTML}`
  }
}
