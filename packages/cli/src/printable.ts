// Text from Cloudflare or from our API goes into messages and plan lines.
// Someone who can edit the zone could put terminal escape sequences in it, so
// every control character (ESC included), the line and paragraph separators
// and the bidirectional controls (overrides, isolates and marks) become a
// visible "?".
export function printable(text: string): string {
  return text.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, '?')
}
