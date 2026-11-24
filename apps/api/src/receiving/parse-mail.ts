import PostalMime from 'postal-mime'
import type { Address } from 'postal-mime'

import type { Authentication, AutomaticKind } from '../database/types'

export interface ParsedAttachment {
  bytes: Uint8Array
  contentType: string
  filename: string
}

export interface ParsedMail {
  attachments: readonly ParsedAttachment[]
  authentication: Authentication | null
  // Sent by a program, not a person: an automatic reply, or list or bulk
  // mail (RFC 3834 Auto-Submitted, or Precedence). Null: a person wrote it.
  automatic: AutomaticKind | null
  cc: readonly string[]
  from: { address: string; name: string | null } | null
  html: string | null
  inReplyTo: string | null
  messageId: string | null
  references: readonly string[]
  // The Reply-To addresses, groups flattened, not checked yet.
  replyTo: readonly string[]
  subject: string | null
  text: string
  to: readonly string[]
}

// Real mail nests a few levels at most. A message nested deeper than this is
// treated as unparsable and kept as raw bytes only.
const maxNestingDepth = 20

function flatten(addresses: readonly Address[] | undefined): {
  address: string
  name: string | null
}[] {
  return (addresses ?? []).flatMap((entry) => {
    if (entry.group !== undefined) {
      return flatten(entry.group)
    }

    return entry.address === undefined || entry.address === ''
      ? []
      : [{ address: entry.address, name: entry.name === '' ? null : entry.name }]
  })
}

function readResult(header: string, method: string): string | null {
  const match = new RegExp(`(?:^|[\\s;])${method}=([a-z]+)`, 'i').exec(header)

  return match?.[1]?.toLowerCase() ?? null
}

function emptyToNull(value: string | undefined): string | null {
  return value === undefined || value.trim() === '' ? null : value.trim()
}

const maxFilenameLength = 255
const maxIdLength = 998

// Ids are stored with angle brackets everywhere, so they are added when the
// sender left them out. An id longer than the RFC 5322 line limit is dropped.
function toRfcId(value: string | undefined): string | null {
  const id = emptyToNull(value)

  if (id === null || id.length > maxIdLength) {
    return null
  }

  return id.startsWith('<') && id.endsWith('>') ? id : `<${id}>`
}

// In-Reply-To may name several ids, with comments between them. The first
// one in angle brackets is the parent. Without brackets the whole value is
// read as one id.
function firstRfcId(value: string | undefined): string | null {
  const first = /<[^<>\s]+>/.exec(value ?? '')?.[0]

  return toRfcId(first ?? value)
}

// Cuts a long name to the limit and keeps a short extension.
function capFilename(filename: string): string {
  if (filename.length <= maxFilenameLength) {
    return filename
  }

  const extension = /\.[^./\\\s]{1,16}$/.exec(filename)?.[0] ?? ''

  return filename.slice(0, maxFilenameLength - extension.length) + extension
}

// Only a header added by the receiving server counts: its authserv-id (the
// token before the first ";") must be the trusted host. The topmost one wins.
function readAuthentication(
  headers: readonly { key: string; value: string }[],
  trustedHost: string | null
): Authentication | null {
  if (trustedHost === null) {
    return null
  }

  const trusted = headers.find(
    (header) =>
      header.key === 'authentication-results' &&
      (header.value.split(';')[0] ?? '')
        .trim()
        .split(/\s+/)[0]
        ?.toLowerCase() === trustedHost.toLowerCase()
  )

  return trusted === undefined
    ? null
    : {
        dkim: readResult(trusted.value, 'dkim'),
        dmarc: readResult(trusted.value, 'dmarc'),
        spf: readResult(trusted.value, 'spf')
      }
}

const listPrecedences = new Set(['bulk', 'junk', 'list'])

// The first word of a header value, lower case, without parameters or
// comments: "auto-replied; owner=..." is auto-replied.
function firstWord(value: string): string {
  return (/^[^\s;(]+/.exec(value.trim())?.[0] ?? '').toLowerCase()
}

// RFC 3834: Auto-Submitted with any value but "no" means a program sent it,
// and Precedence auto_reply is what out-of-office programs set: an automatic
// reply. Precedence bulk, junk or list alone is list or bulk mail, which a
// person may have written. Precedence is older and not standard, but
// programs and lists still set it.
function automaticKind(headers: readonly { key: string; value: string }[]): AutomaticKind | null {
  const isReply = headers.some(
    (header) =>
      (header.key === 'auto-submitted' &&
        firstWord(header.value) !== '' &&
        firstWord(header.value) !== 'no') ||
      (header.key === 'precedence' && firstWord(header.value) === 'auto_reply')
  )

  if (isReply) {
    return 'reply'
  }

  return headers.some(
    (header) => header.key === 'precedence' && listPrecedences.has(firstWord(header.value))
  )
    ? 'list'
    : null
}

// Rejects when the message cannot be parsed. The caller keeps the raw bytes.
export async function parseMail(
  raw: Uint8Array,
  trustedAuthenticationHost: string | null
): Promise<ParsedMail> {
  const email = await PostalMime.parse(raw, { maxNestingDepth })

  const from = flatten(email.from === undefined ? undefined : [email.from])[0]

  return {
    attachments: email.attachments.map((attachment, index) => ({
      bytes:
        attachment.content instanceof ArrayBuffer
          ? new Uint8Array(attachment.content)
          : typeof attachment.content === 'string'
            ? new TextEncoder().encode(attachment.content)
            : attachment.content,
      contentType: attachment.mimeType,
      filename: capFilename(attachment.filename ?? `attachment-${index + 1}`)
    })),
    authentication: readAuthentication(
      email.headers,
      trustedAuthenticationHost
    ),
    automatic: automaticKind(email.headers),
    cc: flatten(email.cc).map((entry) => entry.address),
    from: from ?? null,
    html: email.html ?? null,
    inReplyTo: firstRfcId(email.inReplyTo),
    messageId: toRfcId(email.messageId),
    references: (email.references ?? '')
      .split(/\s+/)
      .filter((reference) => reference !== '')
      .map((reference) => toRfcId(reference))
      .filter((reference) => reference !== null),
    replyTo: flatten(email.replyTo).map((entry) => entry.address),
    subject: emptyToNull(email.subject),
    text: email.text ?? '',
    to: flatten(email.to).map((entry) => entry.address)
  }
}
