// Values and small rules that the API, the CLI and the web app share. This
// module imports nothing, so the web app can use it (as
// @mailbox/core/mail-rules) without pulling Effect into its bundle.

export const mebibyte = 1024 * 1024

// What Cloudflare's sending service takes, and what the store keeps of a
// message. sizeInBytes is the size as sent: attachments count base64-encoded.
export const sendLimits = {
  attachmentCount: 32,
  // The HTML of a message an app sends.
  htmlBytes: 500_000,
  recipientCount: 50,
  sizeInBytes: 25 * mebibyte,
  subjectLength: 1000,
  textBytes: 500_000
} as const

// A send that has been queued this long never finished. It counts as failed,
// and as possibly sent.
export const stuckAfterMilliseconds = 5 * 60_000

// An address as the API, the CLI and the web app accept it: something, an @,
// and a domain with a dot. No spaces, no control characters, and none of the
// characters that wrap, quote or separate addresses in a header (< > " , ;).
// One pattern for every caller.
export const emailPattern =
  /^[^\s\p{Cc}@<>",;]+@[^\s\p{Cc}@<>",;]+\.[^\s\p{Cc}@<>",;]+$/u

// Attachments go out base64-encoded, which turns every 3 bytes into 4.
export function encodedSizeInBytes(sizeInBytes: number): number {
  return Math.ceil((sizeInBytes * 4) / 3)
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

// The subject of a reply: one "Re: " in front, however many the original had.
// Control characters become spaces, so the subject stays one header line.
export function replySubject(subject: string): string {
  const clean = stripControlCharacters(subject, ' ')
    .replaceAll(/ {2,}/g, ' ')
    .replace(/^(\s*re:\s*)+/i, '')
    .trim()

  return clean === '' ? 'Re: (no subject)' : `Re: ${clean}`
}

// Removes control characters (CR and LF included), or puts the replacement in
// their place.
export function stripControlCharacters(value: string, replacement = ''): string {
  return value.replaceAll(/\p{Cc}/gu, replacement)
}

// The message for a message that is past the size limit. The size is the size
// as sent.
export function tooLargeMessage(sizeInBytes: number): string {
  return `This message is ${Math.ceil(sizeInBytes / mebibyte)} MiB. The limit is ${sendLimits.sizeInBytes / mebibyte} MiB. Remove an attachment or share a link instead.`
}

function trimmed(value: number): string {
  return String(Math.round(value * 10) / 10)
}
