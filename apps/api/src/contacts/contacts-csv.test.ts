import { expect, test } from 'bun:test'
import type { EmailAddress } from '@mailbox/core'

import { contactsCsv, csvCell } from './contacts-csv'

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

test('contactsCsv is UTF-8 with a byte order mark, a header row and CRLF line ends', async () => {
  const bytes = contactsCsv([
    {
      address: 'zoe@outside.com' as EmailAddress,
      firstContactAt: '2026-11-01T09:00:00.000Z',
      lastMessageAt: '2026-11-02T09:00:00.000Z',
      lastReceivedAt: '2026-11-01T09:00:00.000Z',
      lastSentAt: '2026-11-02T09:00:00.000Z',
      name: 'Zoë Ünal',
      note: 'Met at "the fair", liked it',
      receivedCount: 1,
      sentCount: 2,
      status: 'not interested',
      wroteFirst: 'contact'
    }
  ])

  expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
  expect(new TextDecoder().decode(bytes.slice(3))).toEqual(
    [
      'Address,Name,Status,Note,Wrote first,First contact,Last sent,Last received,Sent,Received',
      'zoe@outside.com,Zoë Ünal,not interested,"Met at ""the fair"", liked it",contact,2026-11-01T09:00:00.000Z,2026-11-02T09:00:00.000Z,2026-11-01T09:00:00.000Z,2,1',
      ''
    ].join('\r\n')
  )
})
