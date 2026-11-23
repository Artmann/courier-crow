import PostalMime from 'postal-mime'
import type { Address } from 'postal-mime'

import type { Authentication } from '../database/types'

export interface ParsedAttachment {
  bytes: Uint8Array
  contentType: string
  filename: string
}

export interface ParsedMail {
  attachments: readonly ParsedAttachment[]
  authentication: Authentication | null
  cc: readonly string[]
  from: { address: string; name: string | null } | null
  html: string | null
  inReplyTo: string | null
  messageId: string | null
  references: readonly string[]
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

// Rejects when the message cannot be parsed. The caller keeps the raw bytes.
export async function parseMail(raw: Uint8Array): Promise<ParsedMail> {
  const email = await PostalMime.parse(raw, { maxNestingDepth })

  const authenticationHeader = email.headers.find(
    (header) => header.key === 'authentication-results'
  )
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
      filename: attachment.filename ?? `attachment-${index + 1}`
    })),
    authentication:
      authenticationHeader === undefined
        ? null
        : {
            dkim: readResult(authenticationHeader.value, 'dkim'),
            dmarc: readResult(authenticationHeader.value, 'dmarc'),
            spf: readResult(authenticationHeader.value, 'spf')
          },
    cc: flatten(email.cc).map((entry) => entry.address),
    from: from ?? null,
    html: email.html ?? null,
    inReplyTo: emptyToNull(email.inReplyTo),
    messageId: emptyToNull(email.messageId),
    references: (email.references ?? '')
      .split(/\s+/)
      .filter((reference) => reference !== ''),
    subject: emptyToNull(email.subject),
    text: email.text ?? '',
    to: flatten(email.to).map((entry) => entry.address)
  }
}
