import type { ContactSummary } from '../database/contact-queries'

// Contacts as CSV for a spreadsheet: RFC 4180, UTF-8 with a byte order mark
// so spreadsheets read accents right, CRLF line ends.

const byteOrderMark = new Uint8Array([0xef, 0xbb, 0xbf])

const header = [
  'Address',
  'Name',
  'Status',
  'Note',
  'Wrote first',
  'First contact',
  'Last sent',
  'Last received',
  'Sent',
  'Received'
]

// A spreadsheet runs a cell that starts with one of these as a formula. A
// leading ' makes it text.
const formulaStart = /^[=+\-@\t\r]/

export function csvCell(value: number | string | null): string {
  if (value === null) {
    return ''
  }

  const text = typeof value === 'number' ? String(value) : value
  const safe = formulaStart.test(text) ? `'${text}` : text

  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
}

export function contactsCsv(contacts: readonly ContactSummary[]): Uint8Array {
  const rows = contacts.map((contact) =>
    [
      contact.address,
      contact.name,
      contact.status,
      contact.note,
      contact.wroteFirst,
      contact.firstContactAt,
      contact.lastSentAt,
      contact.lastReceivedAt,
      contact.sentCount,
      contact.receivedCount
    ]
      .map(csvCell)
      .join(',')
  )
  const text = new TextEncoder().encode(
    [header.join(','), ...rows].map((line) => `${line}\r\n`).join('')
  )
  const bytes = new Uint8Array(byteOrderMark.length + text.length)

  bytes.set(byteOrderMark)
  bytes.set(text, byteOrderMark.length)

  return bytes
}
