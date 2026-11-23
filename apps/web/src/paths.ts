// Route parameters are decoded by React Router when they are read, so every
// path built for a link is encoded here.
export function composePath(address: string): string {
  return `${mailboxPath(address)}/compose`
}

export function mailboxPath(address: string): string {
  return `/${encodeURIComponent(address)}`
}

export function threadPath(address: string, threadId: string): string {
  return `${mailboxPath(address)}/${encodeURIComponent(threadId)}`
}
