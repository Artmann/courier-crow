// Values and small rules that the API, the CLI and the web app share. This
// module imports nothing but branding.ts, which imports nothing either, so
// the web app can use it (as @couriercrow/core/mail-rules) without pulling
// Effect into its bundle.

export * from './branding'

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

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour

// What one enrolment in a series may hold. The key and the series name are
// counted in characters.
export const seriesLimits = {
  keyLength: 200,
  lastStepAfterMilliseconds: 90 * day,
  nameLength: 100,
  stepCount: 10
} as const

// The largest enrolment request the API reads: every step at its largest
// HTML and text, twice over because JSON escaping can double them (a quote
// becomes \"), and room for the rest of the JSON. Anything larger is refused
// before it is parsed.
export const maxEnrollmentRequestBytes =
  2 * seriesLimits.stepCount * (sendLimits.htmlBytes + sendLimits.textBytes) + 64 * 1024

export const enrollmentTooLargeMessage =
  "This enrolment is too large. Keep each step's HTML and text under 500 KB."

const durationPattern = /^(\d{1,6}) (minute|minutes|hour|hours|day|days)$/
const unitMilliseconds: Record<string, number> = {
  day,
  days: day,
  hour,
  hours: hour,
  minute,
  minutes: minute
}

// '3 days' → milliseconds. Minutes, hours and days, a whole number, one
// space. Anything else is undefined.
export function parseDuration(value: string): number | undefined {
  const match = durationPattern.exec(value.trim())

  if (match === null) {
    return undefined
  }

  const [, count, unit] = match
  const size = unitMilliseconds[unit ?? '']

  return size === undefined ? undefined : Number(count) * size
}

// A duration in the largest unit it is a whole number of.
export function formatDuration(milliseconds: number): string {
  const [size, name] =
    milliseconds > 0 && milliseconds % day === 0
      ? [day, 'day']
      : milliseconds > 0 && milliseconds % hour === 0
        ? [hour, 'hour']
        : [minute, 'minute']
  const count = Math.floor(milliseconds / size)

  return `${count} ${name}${count === 1 ? '' : 's'}`
}

// What the client and the API say about the key and the series name of an
// enrolment.
export const enrollmentMessages = {
  keyTooLong: `The key is too long. Keep it to ${seriesLimits.keyLength} characters or fewer.`,
  missingKey:
    'Give every enrolment a key, for example onboarding-<user id>. It makes retries safe and lets you cancel it.',
  missingSeries: "Name the series, for example series: 'onboarding'.",
  seriesTooLong: `The series name is too long. Keep it to ${seriesLimits.nameLength} characters or fewer.`
} as const

export function keyReusedMessage(key: string): string {
  return `key "${key}" was already used for a different enrolment. Use a new key.`
}

export function notADurationMessage(value: string): string {
  return `"${value}" is not a duration. Use minutes, hours or days, for example "3 days".`
}

// What is wrong with the steps of a series, as the person enrolling should
// read it, or undefined. The client and the API check the same way.
export function findStepsProblem(
  steps: readonly { after: string; subject?: string }[]
): string | undefined {
  if (steps.length === 0) {
    return 'A series needs at least one step.'
  }

  if (steps.length > seriesLimits.stepCount) {
    return `A series can have at most ${seriesLimits.stepCount} steps. This one has ${steps.length}.`
  }

  // Checked as the API stores it: control characters cleaned away first.
  const withoutSubject = steps.findIndex(
    (step) =>
      step.subject !== undefined && stripControlCharacters(step.subject, ' ').trim() === ''
  )

  if (withoutSubject !== -1) {
    return `Step ${withoutSubject + 1} needs a subject.`
  }

  const times: number[] = []

  for (const step of steps) {
    const time = parseDuration(step.after)

    if (time === undefined) {
      return notADurationMessage(step.after)
    }

    times.push(time)
  }

  for (let index = 1; index < times.length; index++) {
    const previous = times[index - 1] ?? 0
    const current = times[index] ?? 0

    if (current < previous) {
      return `Steps must be in order of time. Step ${index + 1} (${steps[index]?.after.trim()}) comes before step ${index} (${steps[index - 1]?.after.trim()}).`
    }
  }

  const last = times.at(-1) ?? 0

  if (last > seriesLimits.lastStepAfterMilliseconds) {
    return `The last step is ${formatDuration(last)} after enrolment. The limit is ${formatDuration(seriesLimits.lastStepAfterMilliseconds)}.`
  }

  return undefined
}

// A send that has been queued this long never finished. It counts as failed,
// and as possibly sent.
export const stuckAfterMilliseconds = 5 * 60_000

// D1 runs at most 1,000 queries in one Worker invocation on the Workers Paid
// plan, and 50 on the Free plan (Cloudflare's D1 limits page; a db.batch()
// counts as one, but nothing here batches, so every statement is a query).
// Every path that runs many statements in one invocation (a request, a
// received message, a scheduled run) stays under this, with room to spare.
export const queriesPerInvocation = 800

// The most changes one POST /api/admin/changes takes. A change runs at most 3
// statements, so a full list stays well under queriesPerInvocation. The CLI
// sends its changes in lists of this size.
export const maxChangesPerRequest = 200

export const tooManyChangesMessage = `That change list has more than ${maxChangesPerRequest} changes. Update the Courier Crow CLI to the version of the app and run deploy again; it sends changes in lists of ${maxChangesPerRequest}.`

// An address as the API, the CLI and the web app accept it: a local part, an
// @, and a domain with a dot. The local part and every label of the domain are
// runs without dots, joined by single dots: no dot at either end, none twice
// in a row, and no domain ending in a dot. No spaces, no control characters,
// no zero-width characters (U+200B to U+200D, U+2060, U+FEFF), no soft
// hyphen (U+00AD) and no bidirectional marks or controls (U+061C, U+200E,
// U+200F, U+202A to U+202E, U+2066 to U+2069), so an address cannot look like
// another one, and none of the characters that wrap, quote or separate
// addresses in a header (< > " , ;). One pattern for every caller.
export const emailPattern =
  /^[^\s\p{Cc}@<>",;.\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]+(\.[^\s\p{Cc}@<>",;.\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]+)*@[^\s\p{Cc}@<>",;.\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]+(\.[^\s\p{Cc}@<>",;.\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]+)+$/u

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

// Outreach: contacts worked out from a mailbox's mail, with a status and a
// note, and saved snippets of text.

export const contactStatuses = [
  'none',
  'contacted',
  'replied',
  'interested',
  'not interested',
  'customer'
] as const

export type ContactStatus = (typeof contactStatuses)[number]

export const outreachLimits = {
  // Contacts in one CSV export.
  exportRows: 10_000,
  // From this many new addresses a day, compose shows the volume notice.
  newAddressesNotice: 20,
  noteLength: 2000,
  snippetNameLength: 60,
  snippetTextLength: 10_000
} as const

export const outreachMessages = {
  // A snippet or a note was saved over a version the writer did not see.
  changedWhileEditing:
    'Someone else changed this while you were editing. Reload to see their version, then make your change again.',
  exportTooLarge:
    'This list has more than 10,000 contacts. Narrow it with a filter or search and export again.',
  noteTooLong: 'A note can be at most 2,000 characters.',
  noteWithoutTime:
    'Send noteUpdatedAt with the note: the noteUpdatedAt of the contact as you last read it.',
  snippetNameMissing: 'Give the snippet a name.',
  snippetNameTooLong: 'A snippet name can be at most 60 characters.'
} as const

export function contactNotFoundMessage(address: string): string {
  return `${address} has not written to or been written from this mailbox.`
}

export function isContactStatus(value: string): value is ContactStatus {
  return (contactStatuses as readonly string[]).includes(value)
}

export function notAStatusMessage(value: string): string {
  return `"${value}" is not a status. Use none, contacted, replied, interested, not interested or customer.`
}

export function snippetNameTakenMessage(name: string): string {
  return `A snippet named "${name}" already exists in this mailbox. Pick another name.`
}

export function snippetTooLongMessage(length: number): string {
  return `A snippet can be at most 10,000 characters. This one has ${length.toLocaleString('en-US')}.`
}

// Placeholders in a snippet, filled when the snippet is inserted into a mail.
// Spaces inside the braces are allowed; the name is matched exactly.
export type PlaceholderValues = {
  firstName: string | null
  myName: string | null
  name: string | null
}

const placeholderPattern = /\{\{[^{}]*\}\}/g
const knownPlaceholderPattern = /\{\{\s*(firstName|myName|name)\s*\}\}/g

// Fills {{firstName}}, {{name}} and {{myName}}. A placeholder without a value,
// and any other {{…}}, stays as written, so the writer sees what is missing.
export function fillPlaceholders(text: string, values: PlaceholderValues): string {
  return text.replaceAll(knownPlaceholderPattern, (whole, key: string) => {
    const value = values[key as keyof PlaceholderValues]?.trim() ?? ''

    return value === '' ? whole : value
  })
}

// Every {{…}} left in a text, in order, with the index where it starts and
// the index after its end.
export function findPlaceholders(
  text: string
): { end: number; start: number; text: string }[] {
  return [...text.matchAll(placeholderPattern)].map((match) => ({
    end: match.index + match[0].length,
    start: match.index,
    text: match[0]
  }))
}

// The first word of a name. Null when there is no name.
export function firstNameOf(name: string | null): string | null {
  const first = name?.trim().split(/\s+/)[0] ?? ''

  return first === '' ? null : first
}

export function unfilledPlaceholderMessage(placeholder: string): string {
  return `This message still contains ${placeholder}. Send it anyway?`
}

// Counts characters, not UTF-16 units, as the limits above do.
export function characterCount(value: string): number {
  return [...value].length
}

function trimmed(value: number): string {
  return String(Math.round(value * 10) / 10)
}
