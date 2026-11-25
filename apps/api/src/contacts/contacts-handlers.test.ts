import { expect, test } from 'bun:test'
import { EmailAddress, queriesPerInvocation } from '@couriercrow/core'
import type { MessageId, ThreadId } from '@couriercrow/core'
import { Effect, Schema } from 'effect'

import { resetStatementCount, statementCount } from '../database/test-database'
import { ThreadRepository } from '../database/thread-repository'
import { unknownClientMessage } from '../identity/identity'
import { chris, sam, setupOutreach } from '../testing/outreach-world'

const decodeEmail = Schema.decodeUnknownSync(EmailAddress)
const hello = decodeEmail('hello@acme.dev')

const noAccessToBilling =
  'You do not have access to billing@acme.dev. Ask the owner to add you to that mailbox in mail.config.ts.'

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000)
}

// A mail sent from hello at a time in the past, saved the way the send path
// saves the outcome of a send.
function sentAt(
  run: Awaited<ReturnType<typeof setupOutreach>>['run'],
  id: string,
  to: readonly string[],
  at: Date,
  mailbox = hello
) {
  return run(
    Effect.gen(function* () {
      yield* (yield* ThreadRepository).saveMessage(
        {
          cc: [],
          from: { address: mailbox, name: null },
          id: id as MessageId,
          mailbox,
          providerMessageId: `<${id}@provider>`,
          sentAt: at,
          state: 'sent',
          subject: 'Hello',
          text: 'Hi.',
          threadId: `thread-${id}` as ThreadId,
          to: to.map((address) => decodeEmail(address))
        },
        {
          attachments: [],
          authentication: null,
          createdBy: decodeEmail('chris@example.com'),
          inReplyTo: null,
          rawKey: null,
          references: [],
          rfcMessageId: `<${id}@provider>`
        }
      )
    })
  )
}

function addresses(body: unknown): string[] {
  return (body as { contacts: { address: string }[] }).contacts.map((contact) => contact.address)
}

test('contacts are listed with their summary, filtered and searched', async () => {
  const world = await setupOutreach()
  const { json, receive, run } = world
  const base = '/api/mailboxes/hello@acme.dev/contacts'

  // Ada: written to 10 days ago, no answer. Bob: written to 10 days ago,
  // answered 9 days ago. Carol: wrote first 8 days ago.
  await sentAt(run, 's1', ['ada@outside.com', 'bob@outside.com'], daysAgo(10))
  await receive({ at: daysAgo(9), from: 'bob@outside.com', messageId: 'b1', name: 'Bob Stone' })
  await receive({ at: daysAgo(8), from: 'carol@outside.com', messageId: 'c1', name: 'Carol' })
  await json(chris, 'PUT', `${base}/ada@outside.com`, { status: 'contacted' })

  const all = await json(sam, 'GET', base)

  expect(all).toEqual({
    body: {
      contacts: [
        {
          address: 'carol@outside.com',
          firstContactAt: expect.any(String),
          lastMessageAt: expect.any(String),
          lastReceivedAt: expect.any(String),
          lastSentAt: null,
          name: 'Carol',
          note: '',
          noteUpdatedAt: null,
          receivedCount: 1,
          sentCount: 0,
          status: 'none',
          wroteFirst: 'contact'
        },
        {
          address: 'bob@outside.com',
          firstContactAt: expect.any(String),
          lastMessageAt: expect.any(String),
          lastReceivedAt: expect.any(String),
          lastSentAt: expect.any(String),
          name: 'Bob Stone',
          note: '',
          noteUpdatedAt: null,
          receivedCount: 1,
          sentCount: 1,
          status: 'none',
          wroteFirst: 'mailbox'
        },
        {
          address: 'ada@outside.com',
          firstContactAt: expect.any(String),
          lastMessageAt: expect.any(String),
          lastReceivedAt: null,
          lastSentAt: expect.any(String),
          name: null,
          note: '',
          noteUpdatedAt: null,
          receivedCount: 0,
          sentCount: 1,
          status: 'contacted',
          wroteFirst: 'mailbox'
        }
      ],
      nextCursor: null
    },
    status: 200
  })

  expect({
    replied: addresses((await json(chris, 'GET', `${base}?filter=replied`)).body),
    search: addresses((await json(chris, 'GET', `${base}?search=stone`)).body),
    status: addresses((await json(chris, 'GET', `${base}?filter=${encodeURIComponent('status:contacted')}`)).body),
    waiting: addresses((await json(chris, 'GET', `${base}?filter=waiting`)).body),
    waitingEleven: addresses((await json(chris, 'GET', `${base}?filter=waiting&waitingDays=11`)).body)
  }).toEqual({
    replied: ['bob@outside.com'],
    search: ['bob@outside.com'],
    status: ['ada@outside.com'],
    waiting: ['ada@outside.com'],
    waitingEleven: []
  })
})

test('an unknown filter, status or number of days is refused with a message', async () => {
  const { json } = await setupOutreach()
  const base = '/api/mailboxes/hello@acme.dev/contacts'

  expect({
    days: await json(chris, 'GET', `${base}?filter=waiting&waitingDays=0`),
    filter: await json(chris, 'GET', `${base}?filter=everyone`),
    status: await json(chris, 'GET', `${base}?filter=${encodeURIComponent('status:lead')}`)
  }).toEqual({
    days: {
      body: { message: 'Waiting days must be a whole number from 1 to 365.' },
      status: 422
    },
    filter: {
      body: { message: '"everyone" is not a filter. Use all, waiting, replied or status:<status>.' },
      status: 422
    },
    status: {
      body: {
        message: '"lead" is not a status. Use none, contacted, replied, interested, not interested or customer.'
      },
      status: 422
    }
  })
})

test('a contact is shown with their threads, newest first', async () => {
  const { json, receive, run } = await setupOutreach()

  await sentAt(run, 's1', ['ada@outside.com'], daysAgo(3))
  await sentAt(run, 's2', ['bob@outside.com'], daysAgo(2))
  await receive({ at: daysAgo(1), from: 'ada@outside.com', messageId: 'a1', name: 'Ada' })

  const found = await json(chris, 'GET', '/api/mailboxes/hello@acme.dev/contacts/ADA@outside.com')

  expect(found).toEqual({
    body: {
      contact: {
        address: 'ada@outside.com',
        firstContactAt: expect.any(String),
        lastMessageAt: expect.any(String),
        lastReceivedAt: expect.any(String),
        lastSentAt: expect.any(String),
        name: 'Ada',
        note: '',
        noteUpdatedAt: null,
        receivedCount: 1,
        sentCount: 1,
        status: 'none',
        wroteFirst: 'mailbox'
      },
      threads: [
        { id: expect.any(String), isRead: false, lastMessageAt: expect.any(String), subject: 'Hello' },
        { id: 'thread-s1', isRead: true, lastMessageAt: expect.any(String), subject: 'Hello' }
      ]
    },
    status: 200
  })
  expect(await json(chris, 'GET', '/api/mailboxes/hello@acme.dev/contacts/nobody@outside.com')).toEqual({
    body: { message: 'nobody@outside.com has not written to or been written from this mailbox.' },
    status: 404
  })
})

test('the status and the note are saved apart, and checked', async () => {
  const { json, run } = await setupOutreach()
  const path = '/api/mailboxes/hello@acme.dev/contacts/ada@outside.com'

  await sentAt(run, 's1', ['ada@outside.com'], daysAgo(3))

  const noted = await json(chris, 'PUT', path, { note: 'Met at the fair.', noteUpdatedAt: null })
  const statused = await json(sam, 'PUT', path, { status: 'not interested' })

  expect({
    longNote: await json(chris, 'PUT', path, { note: 'x'.repeat(2001), noteUpdatedAt: null }),
    noted: (noted.body as { note: string; status: string }),
    statused: (statused.body as { note: string; status: string }),
    unknown: await json(chris, 'PUT', '/api/mailboxes/hello@acme.dev/contacts/nobody@outside.com', {
      note: 'Hi',
      noteUpdatedAt: null
    }),
    wrongStatus: await json(chris, 'PUT', path, { status: 'lead' })
  }).toEqual({
    longNote: { body: { message: 'A note can be at most 2,000 characters.' }, status: 422 },
    noted: expect.objectContaining({ note: 'Met at the fair.', status: 'none' }),
    statused: expect.objectContaining({ note: 'Met at the fair.', status: 'not interested' }),
    unknown: {
      body: { message: 'nobody@outside.com has not written to or been written from this mailbox.' },
      status: 404
    },
    wrongStatus: {
      body: {
        message: '"lead" is not a status. Use none, contacted, replied, interested, not interested or customer.'
      },
      status: 422
    }
  })
})

test('a note written over a version the writer did not see is refused with 409', async () => {
  const { json, run } = await setupOutreach()
  const path = '/api/mailboxes/hello@acme.dev/contacts/ada@outside.com'

  await sentAt(run, 's1', ['ada@outside.com'], daysAgo(3))

  // Chris and Sam both open the contact before anything was noted.
  const chrisSaved = await json(chris, 'PUT', path, { note: 'Chris was here.', noteUpdatedAt: null })
  const samSaved = await json(sam, 'PUT', path, { note: 'Sam was here.', noteUpdatedAt: null })
  const chrisAgain = await json(chris, 'PUT', path, {
    note: 'Chris again.',
    noteUpdatedAt: (chrisSaved.body as { noteUpdatedAt: string }).noteUpdatedAt
  })
  const withoutTime = await json(chris, 'PUT', path, { note: 'No time.' })

  expect({
    chrisAgain: chrisAgain.body,
    note: ((await json(sam, 'GET', path)).body as { contact: { note: string } }).contact.note,
    samSaved,
    withoutTime
  }).toEqual({
    chrisAgain: expect.objectContaining({ note: 'Chris again.' }),
    note: 'Chris again.',
    samSaved: {
      body: {
        message:
          'Someone else changed this while you were editing. Reload to see their version, then make your change again.'
      },
      status: 409
    },
    withoutTime: {
      body: {
        message:
          'Send noteUpdatedAt with the note: the noteUpdatedAt of the contact as you last read it.'
      },
      status: 422
    }
  })
})

test('apps, the deploy client, unknown clients and a mailbox being purged are refused on every outreach endpoint', async () => {
  const { json, sql } = await setupOutreach()
  const base = '/api/mailboxes/billing@acme.dev'
  const endpoints: readonly [string, string, unknown?][] = [
    ['GET', `${base}/snippets`],
    ['POST', `${base}/snippets`, { name: 'Intro', text: 'Hi' }],
    ['PUT', `${base}/snippets/s1`, { name: 'Intro', text: 'Hi', updatedAt: '2026-01-01T00:00:00.000Z' }],
    ['DELETE', `${base}/snippets/s1`],
    ['GET', `${base}/contacts`],
    ['GET', `${base}/contacts.csv`],
    ['GET', `${base}/contacts/ada@outside.com`],
    ['PUT', `${base}/contacts/ada@outside.com`, { status: 'contacted' }],
    ['GET', `${base}/outreach-today`]
  ]
  const forPeople = { message: 'These endpoints are for people.' }
  const answers: unknown[] = []
  const expected: unknown[] = []

  // Chris has access to billing@acme.dev while it is not being purged.
  await sql((client) => client`UPDATE mailboxes SET state = 'purging' WHERE address = 'billing@acme.dev'`)

  for (const [caller, body] of [
    [{ _tag: 'SendingApp', name: 'shop' }, forPeople],
    [{ _tag: 'DeployClient' }, forPeople],
    [{ _tag: 'UnknownClient' }, { message: unknownClientMessage }],
    [chris, { message: 'You do not have access to billing@acme.dev. Ask the owner to add you to that mailbox in mail.config.ts.' }]
  ] as const) {
    for (const [method, path, payload] of endpoints) {
      answers.push({ answer: await json(caller, method, path, payload), caller: caller._tag, method, path })
      expected.push({ answer: { body, status: 403 }, caller: caller._tag, method, path })
    }
  }

  expect(answers).toEqual(expected)
})

test('the contacts of an archived mailbox can be read but not changed', async () => {
  const { archive, json, run } = await setupOutreach()

  await sentAt(run, 's1', ['ada@outside.com'], daysAgo(3), decodeEmail('billing@acme.dev'))
  await archive('billing@acme.dev')

  expect({
    changed: await json(chris, 'PUT', '/api/mailboxes/billing@acme.dev/contacts/ada@outside.com', {
      status: 'customer'
    }),
    listed: addresses((await json(chris, 'GET', '/api/mailboxes/billing@acme.dev/contacts')).body)
  }).toEqual({
    changed: {
      body: {
        message:
          'billing@acme.dev is archived. Add it back to mail.config.ts and deploy before changing its contacts.'
      },
      status: 422
    },
    listed: ['ada@outside.com']
  })
})

test('people without access to the mailbox see none of its contacts', async () => {
  const { json, request, run } = await setupOutreach()
  const base = '/api/mailboxes/billing@acme.dev'
  const forbidden = { body: { message: noAccessToBilling }, status: 403 }

  await sentAt(run, 's1', ['ada@outside.com'], daysAgo(3), decodeEmail('billing@acme.dev'))

  const csv = await request(sam, 'GET', `${base}/contacts.csv`)

  expect({
    changed: await json(sam, 'PUT', `${base}/contacts/ada@outside.com`, { status: 'customer' }),
    csv: { body: await csv.json(), status: csv.status },
    found: await json(sam, 'GET', `${base}/contacts/ada@outside.com`),
    listed: await json(sam, 'GET', `${base}/contacts`),
    today: await json(sam, 'GET', `${base}/outreach-today`)
  }).toEqual({
    changed: forbidden,
    csv: forbidden,
    found: forbidden,
    listed: forbidden,
    today: forbidden
  })
})

test('the CSV export has the filtered contacts, escaped, as a download', async () => {
  const { json, receive, request, run } = await setupOutreach()

  await receive({ at: daysAgo(2), from: 'zoe@outside.com', messageId: 'z1', name: 'Zoë' })
  await receive({ at: daysAgo(1), from: 'eve@outside.com', messageId: 'e1', name: '=1+2' })
  await sentAt(run, 's1', ['ada@outside.com'], daysAgo(3))
  await json(chris, 'PUT', '/api/mailboxes/hello@acme.dev/contacts/eve@outside.com', {
    note: '+1, call back',
    noteUpdatedAt: null,
    status: 'interested'
  })

  const all = await request(chris, 'GET', '/api/mailboxes/hello@acme.dev/contacts.csv')
  const bytes = new Uint8Array(await all.arrayBuffer())
  const lines = new TextDecoder().decode(bytes.slice(3)).split('\r\n')
  const filtered = await request(
    chris,
    'GET',
    `/api/mailboxes/hello@acme.dev/contacts.csv?filter=${encodeURIComponent('status:interested')}`
  )

  expect({
    bom: [...bytes.slice(0, 3)],
    disposition: all.headers.get('content-disposition'),
    filtered: (await filtered.text()).split('\r\n').length,
    lines: lines.map((line) => line.split(',').slice(0, 4).join(',')),
    status: all.status,
    type: all.headers.get('content-type')
  }).toEqual({
    bom: [0xef, 0xbb, 0xbf],
    disposition:
      'attachment; filename="contacts-hello-acme.dev.csv"; filename*=UTF-8\'\'contacts-hello-acme.dev.csv',
    // The header, Eve and the empty end.
    filtered: 3,
    lines: [
      'Address,Name,Status,Note',
      `eve@outside.com,'=1+2,interested,"'+1`,
      'zoe@outside.com,Zoë,none,',
      'ada@outside.com,,none,',
      ''
    ],
    status: 200,
    type: 'text/csv; charset=utf-8'
  })
})

test('an export over several pages has every contact once, the latest mail first', async () => {
  const { request, sql } = await setupOutreach()

  // 1,201 received messages from different addresses, a minute apart.
  await sql((client) => client`
    WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 1201)
    INSERT INTO message_parties (
      message_id, mailbox_address, address, name, direction, sent_or_received_at, counts
    )
    SELECT 'm' || n, 'hello@acme.dev', 'p' || n || '@outside.com', NULL, 'from',
      strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01', '+' || n || ' minutes'), 1
    FROM numbers
  `)

  const response = await request(chris, 'GET', '/api/mailboxes/hello@acme.dev/contacts.csv')
  const lines = new TextDecoder()
    .decode(new Uint8Array(await response.arrayBuffer()).slice(3))
    .split('\r\n')
  const addresses = lines.slice(1, -1).map((line) => line.split(',')[0])

  expect({
    count: addresses.length,
    distinct: new Set(addresses).size,
    first: addresses[0],
    last: addresses.at(-1),
    status: response.status
  }).toEqual({
    count: 1201,
    distinct: 1201,
    first: 'p1201@outside.com',
    last: 'p1@outside.com',
    status: 200
  })
})

test('an export is taken as of its start: mail that comes in while it runs neither skips nor repeats a contact', async () => {
  const { request, sql } = await setupOutreach()
  const addParty = (messageId: string, address: string, at: string) =>
    sql((client) => client`
      INSERT INTO message_parties (
        message_id, mailbox_address, address, name, direction, sent_or_received_at, counts
      ) VALUES (${messageId}, 'hello@acme.dev', ${address}, NULL, 'from', ${at}, 1)
    `)

  // 1,201 received messages from different addresses, a minute apart.
  await sql((client) => client`
    WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 1201)
    INSERT INTO message_parties (
      message_id, mailbox_address, address, name, direction, sent_or_received_at, counts
    )
    SELECT 'm' || n, 'hello@acme.dev', 'p' || n || '@outside.com', NULL, 'from',
      strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01', '+' || n || ' minutes'), 1
    FROM numbers
  `)

  const response = await request(chris, 'GET', '/api/mailboxes/hello@acme.dev/contacts.csv')
  const reader = (response.body as ReadableStream<Uint8Array>).getReader()
  const chunks: Uint8Array[] = []

  // The header, then the first page of 500.
  for (const _ of [1, 2]) {
    const { value } = await reader.read()

    chunks.push(value ?? new Uint8Array())
  }

  // While the download runs: the oldest contact, not exported yet, and one
  // that is, get new mail; a new address writes for the first time.
  const later = new Date(Date.now() + 60_000).toISOString()

  await addParty('late-1', 'p1@outside.com', later)
  await addParty('late-2', 'p1201@outside.com', later)
  await addParty('late-3', 'new@outside.com', later)

  for (;;) {
    const { done, value } = await reader.read()

    if (done) {
      break
    }

    chunks.push(value)
  }

  const text = chunks.map((chunk) => new TextDecoder().decode(chunk)).join('')
  const addresses = text.split('\r\n').slice(1, -1).map((line) => line.split(',')[0])

  expect({
    count: addresses.length,
    distinct: new Set(addresses).size,
    first: addresses[0],
    hasNew: addresses.includes('new@outside.com'),
    last: addresses.at(-1)
  }).toEqual({
    count: 1201,
    distinct: 1201,
    first: 'p1201@outside.com',
    hasNew: false,
    last: 'p1@outside.com'
  })
})

test('an export of more than 10,000 contacts is refused', async () => {
  const { request, sql } = await setupOutreach()

  // 10,001 received messages from different addresses, written directly.
  await sql((client) => client`
    WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 10001)
    INSERT INTO messages (
      id, thread_id, mailbox_address, state, from_address, to_json, cc_json,
      subject, text, created_at
    )
    SELECT 'm' || n, 'thread-many', 'hello@acme.dev', 'received', 'p' || n || '@outside.com',
      '[]', '[]', 'Hi', 'Hi', '2026-01-01T00:00:00.000Z'
    FROM numbers
  `)
  await sql((client) => client`
    INSERT INTO message_parties (
      message_id, mailbox_address, address, name, direction, sent_or_received_at, counts
    )
    SELECT id, mailbox_address, from_address, NULL, 'from', created_at, 1 FROM messages
  `)

  const response = await request(chris, 'GET', '/api/mailboxes/hello@acme.dev/contacts.csv')

  expect({ body: await response.json(), status: response.status }).toEqual({
    body: {
      message:
        'This list has more than 10,000 contacts. Narrow it with a filter or search and export again.'
    },
    status: 422
  })
})

test('the largest export stays within the queries of one invocation', async () => {
  const { request, run, sql } = await setupOutreach()

  // 10,000 received messages from different addresses, the most an export
  // takes.
  await sql((client) => client`
    WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 10000)
    INSERT INTO messages (
      id, thread_id, mailbox_address, state, from_address, to_json, cc_json,
      subject, text, created_at
    )
    SELECT 'm' || n, 'thread-many', 'hello@acme.dev', 'received', 'p' || n || '@outside.com',
      '[]', '[]', 'Hi', 'Hi', '2026-01-01T00:00:00.000Z'
    FROM numbers
  `)
  await sql((client) => client`
    INSERT INTO message_parties (
      message_id, mailbox_address, address, name, direction, sent_or_received_at, counts
    )
    SELECT id, mailbox_address, from_address, NULL, 'from', created_at, 1 FROM messages
  `)

  await run(resetStatementCount)

  const response = await request(chris, 'GET', '/api/mailboxes/hello@acme.dev/contacts.csv')
  const lines = (await response.text()).split('\r\n').filter((line) => line !== '')
  const statements = await run(statementCount)

  // 23: the access check, the count and 20 pages of 500.
  expect(lines.length).toEqual(10_001)
  expect(statements).toBeLessThanOrEqual(queriesPerInvocation)
})

test('outreach-today counts the addresses first written to today', async () => {
  const { json, receive, run, send } = await setupOutreach()

  await receive({ at: new Date(), from: 'ada@outside.com', messageId: 'a1' })
  await sentAt(run, 's-old', ['carol@outside.com'], daysAgo(2))
  await send({ to: ['ada@outside.com', 'bob@outside.com'] })
  await send({ to: ['carol@outside.com', 'dan@outside.com'] })

  expect(await json(chris, 'GET', '/api/mailboxes/hello@acme.dev/outreach-today')).toEqual({
    body: { newAddressesToday: 2 },
    status: 200
  })
})
