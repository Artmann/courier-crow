import { Context } from 'effect'

import { safeContentType } from '../http/content-type'

export type SiteIcon = {
  body: Uint8Array<ArrayBuffer>
  contentType: string
}

type Fetcher = (url: string, init: RequestInit) => Promise<Response>

const maxIconBytes = 256 * 1024
const maxIconsTried = 4
// The links to the icons are in the head, near the start.
const maxPageBytes = 512 * 1024
const timeoutInMilliseconds = 8000

// Finds the icon of the website of a domain. A reference, so tests can put
// another one in its place.
export const FindSiteIcon = Context.Reference<(domain: string) => Promise<SiteIcon | null>>(
  'FindSiteIcon',
  { defaultValue: () => (domain) => findSiteIcon(domain) }
)

// The icon the home page of a domain names, or else its /favicon.ico. Null
// when the domain has no website, or its website no usable icon.
export async function findSiteIcon(
  domain: string,
  fetcher: Fetcher = (url, init) => fetch(url, init)
): Promise<SiteIcon | null> {
  // One limit for everything, so a slow site holds up nothing for long.
  const signal = AbortSignal.timeout(timeoutInMilliseconds)
  const home = `https://${domain}/`

  try {
    const page = await fetcher(home, { headers: { accept: 'text/html' }, signal })
    const base = page.url === '' ? home : page.url
    const html = new TextDecoder().decode((await readStart(page, maxPageBytes)).bytes)
    const addresses = new Set([
      ...(await iconAddresses(html, base)),
      new URL('/favicon.ico', base).href
    ])

    for (const address of [...addresses].slice(0, maxIconsTried)) {
      const icon = await readIcon(address, fetcher, signal)

      if (icon !== null) {
        return icon
      }
    }
  } catch (error) {
    console.warn(`The icon of ${domain} could not be read.`, error)
  }

  return null
}

// The icons a page names: a drawing first, because it is sharp at any size,
// then the others in their order, and the large ones for phones last.
async function iconAddresses(html: string, base: string): Promise<string[]> {
  const found: { address: string; rank: number }[] = []

  await new HTMLRewriter()
    .on('link[rel][href]', {
      element(element) {
        const relations = (element.getAttribute('rel') ?? '').toLowerCase().split(/\s+/)
        const href = (element.getAttribute('href') ?? '').replaceAll('&amp;', '&')
        const isForPhones = relations.includes('apple-touch-icon')

        if ((!isForPhones && !relations.includes('icon')) || !URL.canParse(href, base)) {
          return
        }

        const url = new URL(href, base)

        if (url.protocol === 'https:') {
          found.push({
            address: url.href,
            rank: isForPhones ? 2 : url.pathname.endsWith('.svg') ? 0 : 1
          })
        }
      }
    })
    .transform(new Response(html))
    .text()

  return found.sort((first, second) => first.rank - second.rank).map(({ address }) => address)
}

async function readIcon(
  address: string,
  fetcher: Fetcher,
  signal: AbortSignal
): Promise<SiteIcon | null> {
  const response = await fetcher(address, { headers: { accept: 'image/*' }, signal })
  const contentType = safeContentType(response.headers.get('content-type') ?? '')

  if (!response.ok || !contentType.startsWith('image/')) {
    await response.body?.cancel()

    return null
  }

  const { bytes, isWhole } = await readStart(response, maxIconBytes)

  return isWhole && bytes.length > 0 ? { body: bytes, contentType } : null
}

// At most the first `limit` bytes of a response. The rest is not read.
async function readStart(
  response: Response,
  limit: number
): Promise<{ bytes: Uint8Array<ArrayBuffer>; isWhole: boolean }> {
  const reader = response.body?.getReader()
  const chunks: Uint8Array[] = []
  let length = 0

  while (reader !== undefined && length <= limit) {
    const { done, value } = await reader.read()

    if (done) {
      break
    }

    chunks.push(value)
    length += value.length
  }

  const isWhole = length <= limit

  if (!isWhole) {
    await reader?.cancel()
  }

  const bytes = new Uint8Array(length)
  let offset = 0

  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }

  return { bytes: bytes.slice(0, limit), isWhole }
}
