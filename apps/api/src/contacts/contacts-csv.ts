import type { ContactSummary } from '../database/contact-queries'

// Contacts as CSV for a spreadsheet: RFC 4180, UTF-8 with a byte order mark
// so spreadsheets read accents right, CRLF line ends. Streamed, page by page.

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

function csvLine(contact: ContactSummary): string {
  const cells = [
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

  return `${cells.map(csvCell).join(',')}\r\n`
}

export type ContactPageReader = (
  cursor: string | null
) => Promise<{ contacts: readonly ContactSummary[]; nextCursor: string | null }>

// The CSV as a stream: the byte order mark and the header first, then one
// page of contacts each time the reader wants more, so the whole export is
// never held at once. It ends after the last page or after maxRows rows.
export function contactsCsvStream(
  readPage: ContactPageReader,
  options: { maxRows: number }
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  let cursor: string | null = null
  let isStarted = false
  let rowsWritten = 0

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!isStarted) {
          isStarted = true

          const headerBytes = encoder.encode(`${header.join(',')}\r\n`)
          const first = new Uint8Array(byteOrderMark.length + headerBytes.length)

          first.set(byteOrderMark)
          first.set(headerBytes, byteOrderMark.length)
          controller.enqueue(first)

          return
        }

        const page = await readPage(cursor)
        const rows = page.contacts.slice(0, options.maxRows - rowsWritten)

        if (rows.length > 0) {
          controller.enqueue(encoder.encode(rows.map(csvLine).join('')))
        }

        rowsWritten += rows.length
        cursor = page.nextCursor

        if (cursor === null || rowsWritten >= options.maxRows) {
          controller.close()
        }
      }
    },
    // Nothing is read ahead of the reader.
    { highWaterMark: 0 }
  )
}
