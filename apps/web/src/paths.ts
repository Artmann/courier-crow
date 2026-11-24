// Route parameters are decoded by React Router when they are read, so every
// path built for a link is encoded here.
export function appMessagePath(name: string, id: string): string {
  return `${appPath(name)}/${encodeURIComponent(id)}`
}

// No mailbox address is "apps", so the app logs live beside the mailboxes.
export function appPath(name: string): string {
  return `/apps/${encodeURIComponent(name)}`
}

// "series" and "unsubscribed" are never message ids, which are uuids.
export function appSeriesPath(name: string): string {
  return `${appPath(name)}/series`
}

export function appUnsubscribedPath(name: string): string {
  return `${appPath(name)}/unsubscribed`
}

export function enrollmentPath(name: string, id: string): string {
  return `${appSeriesPath(name)}/${encodeURIComponent(id)}`
}

export function composePath(address: string): string {
  return `${mailboxPath(address)}/compose`
}

export function mailboxPath(address: string): string {
  return `/${encodeURIComponent(address)}`
}

export function contactPath(address: string, contactAddress: string): string {
  return `${contactsPath(address)}/${encodeURIComponent(contactAddress)}`
}

export function contactsPath(address: string): string {
  return `${mailboxPath(address)}/contacts`
}

// Compose with the address in To.
export function writeToPath(address: string, to: string): string {
  return `${composePath(address)}?${new URLSearchParams({ to })}`
}

// "snippets" and "contacts" are never thread ids, which are uuids.
export function snippetsPath(address: string): string {
  return `${mailboxPath(address)}/snippets`
}

export function threadPath(address: string, threadId: string): string {
  return `${mailboxPath(address)}/${encodeURIComponent(threadId)}`
}
