import type { Message } from '../api/types'

const mebibyte = 1024 * 1024
const attachmentLimitInBytes = 25 * mebibyte

const addressPattern = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/

type ParsedRecipients = {
  invalid: string[]
  valid: string[]
}

type ReplyTarget = {
  messageId: string
  to: string[]
}

// The most file bytes a message can carry, in whole MiB. Files are sent
// base64-encoded, so 3 bytes of file count as 4 against the limit.
export const largestFilesInMebibytes = Math.floor(
  (attachmentLimitInBytes * 3) / 4 / mebibyte
)

// The message for a file or a set of files that is past the limit, or null.
// The total is the size as sent: see sentAttachmentSize.
export function attachmentLimitMessage(totalInBytes: number): string | null {
  if (totalInBytes <= attachmentLimitInBytes) {
    return null
  }

  return `This message is ${Math.ceil(totalInBytes / mebibyte)} MiB. The limit is 25 MiB. Remove an attachment or share a link instead.`
}

type CommittedRecipients = {
  // The message for the first value that is not an address, or null.
  error: string | null
  recipients: string[]
  // What is left in the input: the values that were not addresses.
  text: string
}

// Moves the addresses in what a person typed into the list of recipients.
// Values that are not addresses stay in the input, so they can be fixed.
export function commitRecipients(
  recipients: string[],
  text: string
): CommittedRecipients {
  const parsed = parseRecipients(text)
  const first = parsed.invalid[0]

  return {
    error: first === undefined ? null : invalidAddressMessage(first),
    recipients: [...new Set([...recipients, ...parsed.valid])],
    text: parsed.invalid.join(', ')
  }
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`
  }

  if (bytes < mebibyte) {
    return `${trimmed(bytes / 1024)} KiB`
  }

  return `${trimmed(bytes / mebibyte)} MiB`
}

export function invalidAddressMessage(value: string): string {
  return `"${value}" is not a valid email address. Check it and try again.`
}

// Reads what a person typed or pasted into a recipient field. A name with an
// address in angle brackets gives the address.
export function parseRecipients(text: string): ParsedRecipients {
  const result: ParsedRecipients = { invalid: [], valid: [] }

  for (const part of text.split(/[,;\n]/)) {
    const value = part.trim()

    if (value === '') {
      continue
    }

    const inBrackets = /<([^<>]*)>\s*$/.exec(value)
    const address = (inBrackets?.[1] ?? value).trim()

    if (addressPattern.test(address)) {
      result.valid.push(address)
    } else {
      result.invalid.push(value)
    }
  }

  return result
}

export function replySubject(subject: string): string {
  const clean = subject.replace(/^(\s*re:\s*)+/i, '').trim()

  return clean === '' ? 'Re: (no subject)' : `Re: ${clean}`
}

// The message a reply answers: the newest one that was received, or else the
// newest one we sent. Drafts and failed sends are never answered. A received
// message is answered at its first Reply-To address, or else at its sender.
export function replyTarget(messages: Message[]): ReplyTarget | null {
  const answerable = messages.filter(
    (message) => message.state === 'received' || message.state === 'sent'
  )
  const newestReceived = answerable.findLast(
    (message) => message.state === 'received'
  )

  if (newestReceived !== undefined) {
    return {
      messageId: newestReceived.id,
      to: [newestReceived.replyTo[0] ?? newestReceived.from.address]
    }
  }

  const newest = answerable.at(-1)

  return newest === undefined
    ? null
    : { messageId: newest.id, to: [...newest.to] }
}

// An attachment goes out base64-encoded, which turns every 3 bytes into 4.
// The send limit applies to that size, as in the API (sentSizeInBytes).
export function sentAttachmentSize(sizeInBytes: number): number {
  return Math.ceil((sizeInBytes * 4) / 3)
}

function trimmed(value: number): string {
  return String(Math.round(value * 10) / 10)
}
