import { expect, test } from 'bun:test'
import type { EmailAddress } from '@couriercrow/core'

import type { ContactSummary } from '../database/contact-queries'
import { contactsCsvStream, csvCell } from './contacts-csv'

test('csvCell quotes what RFC 4180 needs quoted and escapes formula starts', () => {
  expect([
    csvCell('plain'),
    csvCell('a, b'),
    csvCell('say "hi"'),
    csvCell('two\nlines'),
    csvCell('=SUM(A1:A9)'),
    csvCell('+1 555'),
    csvCell('-2'),
    csvCell('@home'),
    csvCell('\tindent'),
    csvCell('\rreturn'),
    csvCell('=a,b'),
    csvCell(''),
    csvCell(null),
    csvCell(3)
  ]).toEqual([
    'plain',
    '"a, b"',
    '"say ""hi"""',
    '"two\nlines"',
    "'=SUM(A1:A9)",
    "'+1 555",
    "'-2",
    "'@home",
    "'\tindent",
    `"'\rreturn"`,
    `"'=a,b"`,
    '',
    '',
    '3'
  ])
})

function contact(address: string, overrides: Partial<ContactSummary> = {}): ContactSummary {
  return {
    address: address as EmailAddress,
    firstContactAt: '2026-11-01T09:00:00.000Z',
    lastMessageAt: '2026-11-02T09:00:00.000Z',
    lastReceivedAt: '2026-11-01T09:00:00.000Z',
    lastSentAt: '2026-11-02T09:00:00.000Z',
    name: null,
    note: '',
    noteUpdatedAt: null,
    receivedCount: 1,
    sentCount: 2,
    status: 'none',
    wroteFirst: 'contact',
    ...overrides
  }
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

test('the CSV is UTF-8 with a byte order mark, a header row and CRLF line ends', async () => {
  const bytes = await readAll(
    contactsCsvStream(
      () =>
        Promise.resolve({
          contacts: [
            contact('zoe@outside.com', {
              name: 'Zoë Ünal',
              note: 'Met at "the fair", liked it',
              status: 'not interested'
            })
          ],
          nextCursor: null
        }),
      { maxRows: 10 }
    )
  )

  expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
  expect(new TextDecoder().decode(bytes.slice(3))).toEqual(
    [
      'Address,Name,Status,Note,Wrote first,First contact,Last sent,Last received,Sent,Received',
      'zoe@outside.com,Zoë Ünal,not interested,"Met at ""the fair"", liked it",contact,2026-11-01T09:00:00.000Z,2026-11-02T09:00:00.000Z,2026-11-01T09:00:00.000Z,2,1',
      ''
    ].join('\r\n')
  )
})

test('the CSV reads one page at a time, only when the reader wants more, and stops at the limit', async () => {
  const cursors: (string | null)[] = []
  const pages: Record<string, { contacts: ContactSummary[]; nextCursor: string | null }> = {
    first: {
      contacts: [contact('a@outside.com'), contact('b@outside.com')],
      nextCursor: 'second'
    },
    second: {
      contacts: [contact('c@outside.com'), contact('d@outside.com')],
      nextCursor: 'third'
    },
    third: { contacts: [contact('e@outside.com')], nextCursor: null }
  }
  const stream = contactsCsvStream(
    (cursor) => {
      cursors.push(cursor)

      return Promise.resolve(pages[cursor ?? 'first'] ?? { contacts: [], nextCursor: null })
    },
    { maxRows: 3 }
  )
  const reader = stream.getReader()
  const decoder = new TextDecoder()

  await reader.read()

  const afterHeader = [...cursors]
  const firstPage = decoder.decode((await reader.read()).value)
  const afterFirstPage = [...cursors]
  const rest: string[] = []

  for (;;) {
    const { done, value } = await reader.read()

    if (done) {
      break
    }

    rest.push(decoder.decode(value))
  }

  expect({ afterFirstPage, afterHeader, cursors, firstPage, rest }).toEqual({
    afterFirstPage: [null],
    afterHeader: [],
    cursors: [null, 'second'],
    firstPage: expect.stringMatching(/^a@outside\.com,.*\r\nb@outside\.com,.*\r\n$/),
    // The limit cuts the second page after one row, and nothing more is read.
    rest: [expect.stringMatching(/^c@outside\.com,.*\r\n$/)]
  })
})
