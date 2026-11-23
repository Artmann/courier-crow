// "type/subtype" only. Anything else, parameters included, is dropped so a
// stored value can never break the header.
export function safeContentType(contentType: string): string {
  const match = /^\s*([a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*)\s*(;|$)/i.exec(
    contentType
  )

  return match?.[1]?.toLowerCase() ?? 'application/octet-stream'
}
