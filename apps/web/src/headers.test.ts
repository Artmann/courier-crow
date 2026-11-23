import { describe, expect, it } from 'bun:test'

// Vite copies everything in public/ to dist/, and Cloudflare reads _headers
// from the root of the assets. Checking the source is checking what ships.
const headers = await Bun.file(
  new URL('../public/_headers', import.meta.url)
).text()

function valueOf(name: string): string | undefined {
  const line = headers
    .split('\n')
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate.toLowerCase().startsWith(`${name.toLowerCase()}:`))

  return line?.slice(name.length + 1).trim()
}

describe('_headers', () => {
  it('applies to every path', () => {
    expect(headers.split('\n')[0]?.trim()).toEqual('/*')
  })

  it('sets the isolation and sniffing headers', () => {
    expect(valueOf('Cross-Origin-Opener-Policy')).toEqual('same-origin')
    expect(valueOf('X-Frame-Options')).toEqual('DENY')
    expect(valueOf('X-Content-Type-Options')).toEqual('nosniff')
    expect(valueOf('Referrer-Policy')).toEqual('no-referrer')
  })

  it('sets a content security policy for the app shell', () => {
    expect(valueOf('Content-Security-Policy')).toEqual(
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; frame-src 'self' about:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    )
  })

  it('stays within the length Cloudflare accepts for a line', () => {
    for (const line of headers.split('\n')) {
      expect(line.length).toBeLessThan(2000)
    }
  })
})
