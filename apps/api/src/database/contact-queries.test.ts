import { expect, test } from 'bun:test'
import { EmailAddress } from '@couriercrow/core'
import type { Message, MessageId, ThreadId } from '@couriercrow/core'
import { Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'

import { receiveMail } from '../receiving/receive-mail'
import { RawMailStoreMemory } from '../storage/raw-mail-store'
import { ContactQueries, listContactsStatement } from './contact-queries'
import type { ContactFilter, ContactSummary } from './contact-queries'
import { DirectoryRepository } from './directory-repository'
import { seedExampleDirectory, TestDatabase } from './test-database'
import { ThreadRepository } from './thread-repository'

const layer = Layer.mergeAll(
  ContactQueries.layer,
  DirectoryRepository.layer,
  RawMailStoreMemory,
  ThreadRepository.layer
).pipe(Layer.provideMerge(TestDatabase))

type Services = Layer.Success<typeof layer>

const decodeEmail = Schema.decodeUnknownSync(EmailAddress)
const ada = decodeEmail('ada@outside.com')
const billing = decodeEmail('billing@acme.dev')
const bob = decodeEmail('bob@outside.com')
const chris = decodeEmail('chris@example.com')
const hello = decodeEmail('hello@acme.dev')

function run<Value, Failure>(
  program: Effect.Effect<Value, Failure, Services>
): Promise<Value> {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* seedExampleDirectory

        return yield* program
      }).pipe(Effect.provide(layer))
    ) as Effect.Effect<Value, Failure, never>
  )
}

function at(day: number, hour = 9): Date {
  return new Date(Date.UTC(2026, 10, day, hour))
}

// Mail from an outside address, stored by the real receiving code.
function receive(options: {
  at: Date
  from: string
  headers?: readonly string[]
  messageId: string
  name?: string
  to?: string
}) {
  const from =
    options.name === undefined ? options.from : `${options.name} <${options.from}>`
  const raw = new TextEncoder().encode(
    [
      `From: ${from}`,
      `To: ${options.to ?? 'hello@acme.dev'}`,
      'Subject: Hello',
      `Message-ID: <${options.messageId}@outside.com>`,
      `Date: ${options.at.toUTCString()}`,
      ...(options.headers ?? []),
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Hi.',
      ''
    ].join('\r\n')
  )

  return receiveMail({
    raw,
    receivedAt: options.at,
    recipient: options.to ?? 'hello@acme.dev',
    sender: options.from,
    trustedAuthenticationHost: null
  })
}

function outgoing(
  id: string,
  state: 'draft' | 'failed' | 'queued' | 'sent',
  recipients: { cc?: readonly EmailAddress[]; to: readonly EmailAddress[] },
  sentAt = at(1)
): Message {
  const content = {
    cc: recipients.cc ?? [],
    from: { address: hello, name: 'Hello' },
    id: id as MessageId,
    mailbox: hello,
    subject: 'Hello',
    text: 'Hi.',
    threadId: `thread-${id}` as ThreadId,
    to: recipients.to
  }

  switch (state) {
    case 'draft':
      return { ...content, state }

    case 'failed':
      return { ...content, reason: 'Refused.', state }

    case 'queued':
      return { ...content, state }

    case 'sent':
      return { ...content, providerMessageId: `<${id}@provider>`, sentAt, state }
  }
}

// The send path saves the outcome of a send with saveMessage.
function send(
  id: string,
  recipients: { cc?: readonly EmailAddress[]; to: readonly EmailAddress[] },
  sentAt: Date,
  state: 'draft' | 'failed' | 'queued' | 'sent' = 'sent'
) {
  return Effect.gen(function* () {
    yield* (yield* ThreadRepository).saveMessage(
      outgoing(id, state, recipients, sentAt),
      {
        attachments: [],
        authentication: null,
        createdBy: chris,
        inReplyTo: null,
        rawKey: null,
        references: [],
        rfcMessageId: state === 'sent' ? `<${id}@provider>` : null
      }
    )
  })
}

const all: ContactFilter = { _tag: 'all' }

function list(
  filter: ContactFilter = all,
  options: { cursor?: string; mailbox?: EmailAddress; search?: string } = {}
) {
  return Effect.gen(function* () {
    return yield* (yield* ContactQueries).listContacts({
      cursor: options.cursor ?? null,
      filter,
      mailbox: options.mailbox ?? hello,
      search: options.search ?? null
    })
  })
}

function contact(
  overrides: Partial<ContactSummary> & { address: EmailAddress }
): ContactSummary {
  return {
    firstContactAt: at(1).toISOString(),
    lastMessageAt: at(1).toISOString(),
    lastReceivedAt: null,
    lastSentAt: null,
    name: null,
    note: '',
    noteUpdatedAt: null,
    receivedCount: 0,
    sentCount: 0,
    status: 'none',
    wroteFirst: 'mailbox',
    ...overrides
  }
}

test('contacts come from received and sent mail, with who wrote first, counts and times', async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* receive({ at: at(1), from: 'ada@outside.com', messageId: 'a1', name: 'Ada Lovelace' })
      yield* send('s1', { cc: [ada], to: [bob] }, at(2))
      yield* receive({ at: at(3), from: 'bob@outside.com', messageId: 'b1', name: 'Bob' })
      yield* receive({ at: at(4), from: 'ada@outside.com', messageId: 'a2', name: 'Ada' })

      return yield* list()
    })
  )

  expect<unknown>(result).toEqual({
    contacts: [
      contact({
        address: ada,
        firstContactAt: at(1).toISOString(),
        lastMessageAt: at(4).toISOString(),
        lastReceivedAt: at(4).toISOString(),
        lastSentAt: at(2).toISOString(),
        name: 'Ada',
        receivedCount: 2,
        sentCount: 1,
        wroteFirst: 'contact'
      }),
      contact({
        address: bob,
        firstContactAt: at(2).toISOString(),
        lastMessageAt: at(3).toISOString(),
        lastReceivedAt: at(3).toISOString(),
        lastSentAt: at(2).toISOString(),
        name: 'Bob',
        receivedCount: 1,
        sentCount: 1,
        wroteFirst: 'mailbox'
      })
    ],
    nextCursor: null
  })
})

test('mailboxes of this deployment, drafts, queued and failed mail make no contacts', async () => {
  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* send('s1', { cc: [billing], to: [bob, hello] }, at(2))
      yield* send('d1', { to: [ada] }, at(2), 'draft')
      yield* send('q1', { to: [ada] }, at(2), 'queued')
      yield* send('f1', { to: [ada] }, at(2), 'failed')
      yield* receive({ at: at(3), from: 'billing@acme.dev', messageId: 'm1' })

      return {
        contacts: (yield* list()).contacts.map((found) => found.address),
        parties: yield* sql<{ address: string; direction: string; message_id: string }>`
          SELECT message_id, address, direction FROM message_parties
          ORDER BY message_id, address
        `
      }
    })
  )

  expect<unknown>(result).toEqual({
    contacts: [bob],
    parties: [
      { address: 'ada@outside.com', direction: 'to', message_id: 'd1' },
      { address: 'ada@outside.com', direction: 'to', message_id: 'f1' },
      { address: 'ada@outside.com', direction: 'to', message_id: 'q1' },
      { address: 'bob@outside.com', direction: 'to', message_id: 's1' }
    ]
  })
})

test('party rows carry the time of their message and whether it counts, also after its state changes', async () => {
  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* receive({ at: at(1), from: 'ada@outside.com', messageId: 'a1', name: 'Ada' })
      yield* send('s1', { to: [bob] }, at(2), 'draft')

      const asDraft = yield* sql<{ counts: number }>`
        SELECT counts FROM message_parties WHERE message_id = 's1'
      `

      yield* send('s1', { to: [bob] }, at(2))

      return {
        asDraft,
        rows: yield* sql<{
          address: string
          counts: number
          direction: string
          sent_or_received_at: string
        }>`
          SELECT address, direction, counts, sent_or_received_at FROM message_parties
          ORDER BY sent_or_received_at
        `
      }
    })
  )

  expect<unknown>(result).toEqual({
    asDraft: [{ counts: 0 }],
    rows: [
      {
        address: 'ada@outside.com',
        counts: 1,
        direction: 'from',
        sent_or_received_at: at(1).toISOString()
      },
      {
        address: 'bob@outside.com',
        counts: 1,
        direction: 'to',
        sent_or_received_at: at(2).toISOString()
      }
    ]
  })
})

test('the contact list reads only party rows and notes, through the index, among 5,000 messages', async () => {
  const plan = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* sql`
        WITH RECURSIVE numbers (number) AS (
          SELECT 1 UNION ALL SELECT number + 1 FROM numbers WHERE number < 5000
        )
        INSERT INTO messages (
          id, thread_id, mailbox_address, state, from_address, to_json, cc_json,
          subject, text, thread_updated, created_at, sent_at
        )
        SELECT 'm' || number, 't' || number, 'hello@acme.dev', 'sent', 'hello@acme.dev',
          json_array('person' || (number % 700) || '@outside.com'), '[]', 'Hello', 'Hi.', 1,
          '2026-11-01T00:00:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ', '2026-11-01', '+' || number || ' minutes')
        FROM numbers
      `
      yield* sql`
        INSERT INTO message_parties (
          message_id, mailbox_address, address, name, direction, sent_or_received_at, counts
        )
        SELECT id, mailbox_address, json_extract(to_json, '$[0]'), NULL, 'to', sent_at, 1
        FROM messages
      `

      const [text, parameters] = listContactsStatement(sql, {
        cursor: null,
        filter: { _tag: 'waiting', lastSentBefore: '2026-11-03T00:00:00.000Z' },
        mailbox: hello,
        search: 'person1'
      }).compile()
      const rows = yield* sql.unsafe<{ detail: string }>(
        `EXPLAIN QUERY PLAN ${text}`,
        parameters
      )
      const page = yield* list({ _tag: 'all' })

      return {
        details: rows.map((row) => row.detail),
        pageSize: page.contacts.length
      }
    })
  )

  expect({
    pageSize: plan.pageSize,
    readsMessages: plan.details.some((detail) => /\bmessages\b/.test(detail)),
    usesIndex: plan.details.some((detail) => detail.includes('message_parties_by_contact'))
  }).toEqual({ pageSize: 50, readsMessages: false, usesIndex: true })
})

test('a tagged address of a mailbox is not a contact; tagged outside addresses are contacts of their own', async () => {
  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* send(
        's1',
        {
          to: [
            decodeEmail('hello+x@acme.dev'),
            decodeEmail('kim+news@x.com'),
            decodeEmail('kim@x.com')
          ]
        },
        at(1)
      )
      yield* receive({ at: at(2), from: 'billing+bounce@acme.dev', messageId: 'b1' })

      return {
        contacts: (yield* list()).contacts.map((found) => found.address),
        parties: yield* sql<{ address: string }>`
          SELECT address FROM message_parties ORDER BY address
        `
      }
    })
  )

  expect<unknown>(result).toEqual({
    contacts: ['kim+news@x.com', 'kim@x.com'],
    parties: [{ address: 'kim+news@x.com' }, { address: 'kim@x.com' }]
  })
})

test('a mailbox whose own local part has a + is not a contact, with or without a further tag', async () => {
  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* sql`INSERT INTO mailboxes (address, domain, state) VALUES ('team+ops@acme.dev', 'acme.dev', 'active')`
      yield* send('s1', { to: [decodeEmail('team+ops@acme.dev'), ada] }, at(1))
      yield* receive({ at: at(2), from: 'team+ops@acme.dev', messageId: 't1' })

      return {
        contacts: (yield* list()).contacts.map((found) => found.address),
        parties: yield* sql<{ address: string }>`
          SELECT address FROM message_parties ORDER BY address
        `
      }
    })
  )

  expect<unknown>(result).toEqual({
    contacts: [ada],
    parties: [{ address: 'ada@outside.com' }]
  })
})

test('an address that becomes a mailbox of the deployment stops being a contact', async () => {
  const result = await run(
    Effect.gen(function* () {
      const contacts = yield* ContactQueries
      const sql = yield* SqlClient

      yield* receive({ at: at(1), from: 'sales@acme.dev', messageId: 's1' })
      yield* receive({ at: at(2), from: 'sales+leads@acme.dev', messageId: 's2' })
      yield* send('o1', { to: [ada] }, at(3))

      const before = (yield* list()).contacts.map((found) => found.address)

      yield* sql`INSERT INTO mailboxes (address, domain, state) VALUES ('sales@acme.dev', 'acme.dev', 'active')`

      return {
        after: (yield* list()).contacts.map((found) => found.address),
        before,
        found: Option.isSome(yield* contacts.findContact(hello, decodeEmail('sales@acme.dev'))),
        newToday: yield* contacts.countNewAddressesSince(hello, at(1).toISOString())
      }
    })
  )

  expect<unknown>(result).toEqual({
    after: [ada],
    before: [ada, 'sales+leads@acme.dev', 'sales@acme.dev'],
    found: false,
    newToday: 1
  })
})

test('mail whose From could not be read makes no contact of the fallback sender', async () => {
  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const raw = (lines: readonly string[]) => new TextEncoder().encode(`${lines.join('\r\n')}\r\n`)

      // No From header: stored with the envelope sender.
      yield* receiveMail({
        raw: raw(['To: hello@acme.dev', 'Subject: Hi', 'Message-ID: <n1@outside.com>', '', 'Hi.']),
        receivedAt: at(1),
        recipient: 'hello@acme.dev',
        sender: 'bounce@outside.com',
        trustedAuthenticationHost: null
      })
      // Neither From nor the envelope sender is an address.
      yield* receiveMail({
        raw: raw(['From: not an address', 'To: hello@acme.dev', 'Message-ID: <n2@outside.com>', '', 'Hi.']),
        receivedAt: at(2),
        recipient: 'hello@acme.dev',
        sender: 'also not an address',
        trustedAuthenticationHost: null
      })

      return {
        contacts: (yield* list()).contacts,
        messages: yield* sql<{ from_address: string }>`
          SELECT from_address FROM messages ORDER BY created_at
        `,
        parties: yield* sql<{ address: string }>`SELECT address FROM message_parties`
      }
    })
  )

  expect<unknown>(result).toEqual({
    contacts: [],
    messages: [{ from_address: 'bounce@outside.com' }, { from_address: 'unknown@unknown.invalid' }],
    parties: []
  })
})

test('saving a message again replaces its party rows', async () => {
  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      yield* send('s1', { to: [ada] }, at(2), 'draft')
      yield* send('s1', { to: [bob] }, at(2))

      return {
        contacts: (yield* list()).contacts.map((found) => found.address),
        parties: yield* sql<{ address: string }>`SELECT address FROM message_parties`
      }
    })
  )

  expect<unknown>(result).toEqual({
    contacts: [bob],
    parties: [{ address: 'bob@outside.com' }]
  })
})

test('party rows written before a save failed stay invisible, and the retry replaces them', async () => {
  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient

      // The message insert fails, after the party rows.
      yield* sql`
        CREATE TRIGGER stop_messages BEFORE INSERT ON messages
        BEGIN SELECT RAISE(ABORT, 'stopped'); END
      `
      const failure = yield* Effect.flip(send('s1', { to: [ada] }, at(2)))
      const afterFailure = {
        contacts: (yield* list()).contacts,
        parties: yield* sql<{ address: string }>`SELECT address FROM message_parties`
      }

      yield* sql`DROP TRIGGER stop_messages`
      yield* send('s1', { to: [ada] }, at(2))

      return {
        afterFailure,
        contacts: (yield* list()).contacts.map((found) => found.address),
        failure: failure._tag,
        parties: yield* sql<{ address: string }>`SELECT address FROM message_parties`
      }
    })
  )

  expect<unknown>(result).toEqual({
    afterFailure: { contacts: [], parties: [{ address: 'ada@outside.com' }] },
    contacts: [ada],
    failure: 'SqlError',
    parties: [{ address: 'ada@outside.com' }]
  })
})

test('mail from a contacted address makes them replied; another status is kept', async () => {
  const result = await run(
    Effect.gen(function* () {
      const contacts = yield* ContactQueries
      const sql = yield* SqlClient

      yield* send('s1', { to: [ada, bob] }, at(1))
      yield* contacts.saveNote(hello, ada, { status: 'contacted' }, chris)
      yield* contacts.saveNote(hello, bob, { status: 'interested' }, chris)
      yield* receive({ at: at(2), from: 'ada@outside.com', messageId: 'a1' })
      yield* receive({ at: at(2), from: 'bob@outside.com', messageId: 'b1' })

      const afterReply = yield* sql<{ address: string; status: string; updated_by: string | null }>`
        SELECT address, status, updated_by FROM contact_notes ORDER BY address
      `

      // A person sets contacted again; the same mail delivered again changes
      // nothing.
      yield* contacts.saveNote(hello, ada, { status: 'contacted' }, chris)
      const again = yield* receive({ at: at(2), from: 'ada@outside.com', messageId: 'a1' })

      return {
        afterDuplicate: yield* sql<{ status: string }>`
          SELECT status FROM contact_notes WHERE address = 'ada@outside.com'
        `,
        afterReply,
        again: again._tag
      }
    })
  )

  expect<unknown>(result).toEqual({
    afterDuplicate: [{ status: 'contacted' }],
    afterReply: [
      { address: 'ada@outside.com', status: 'replied', updated_by: null },
      { address: 'bob@outside.com', status: 'interested', updated_by: 'chris@example.com' }
    ],
    again: 'AlreadyStored'
  })
})

test('an out-of-office reply is stored as automatic and does not make a contacted address replied', async () => {
  const result = await run(
    Effect.gen(function* () {
      const contacts = yield* ContactQueries
      const sql = yield* SqlClient
      const raw = yield* Effect.promise(() =>
        Bun.file(new URL('../receiving/fixtures/out-of-office.eml', import.meta.url)).bytes()
      )

      yield* send('s1', { to: [ada] }, at(1))
      yield* contacts.saveNote(hello, ada, { status: 'contacted' }, chris)
      yield* receiveMail({
        raw,
        receivedAt: at(2),
        recipient: 'hello@acme.dev',
        sender: 'ada@outside.com',
        trustedAuthenticationHost: null
      })

      return {
        messages: yield* sql<{ automatic_kind: string | null; state: string }>`
          SELECT state, automatic_kind FROM messages ORDER BY state
        `,
        status: Option.getOrThrow(yield* contacts.findContact(hello, ada)).status
      }
    })
  )

  expect(result).toEqual({
    messages: [
      { automatic_kind: 'reply', state: 'received' },
      { automatic_kind: null, state: 'sent' }
    ],
    status: 'contacted'
  })
})

test('an answer through a list counts as a reply; an automatic reply neither counts as writing back nor ends waiting', async () => {
  const result = await run(
    Effect.gen(function* () {
      const contacts = yield* ContactQueries
      const sql = yield* SqlClient

      yield* send('s1', { to: [ada, bob] }, at(1))
      yield* contacts.saveNote(hello, ada, { status: 'contacted' }, chris)
      yield* contacts.saveNote(hello, bob, { status: 'contacted' }, chris)
      yield* receive({
        at: at(2),
        from: 'ada@outside.com',
        headers: ['Auto-Submitted: auto-replied'],
        messageId: 'a1'
      })
      yield* receive({
        at: at(2),
        from: 'bob@outside.com',
        headers: ['Precedence: list'],
        messageId: 'b1'
      })

      const addresses = (filter: ContactFilter) =>
        Effect.map(list(filter), (page) => page.contacts.map((found) => found.address))

      return {
        messages: yield* sql<{ automatic_kind: string | null; from_address: string }>`
          SELECT from_address, automatic_kind FROM messages
          WHERE state = 'received' ORDER BY from_address
        `,
        replied: yield* addresses({ _tag: 'replied' }),
        statuses: [
          Option.getOrThrow(yield* contacts.findContact(hello, ada)).status,
          Option.getOrThrow(yield* contacts.findContact(hello, bob)).status
        ],
        waiting: yield* addresses({ _tag: 'waiting', lastSentBefore: at(5).toISOString() })
      }
    })
  )

  expect<unknown>(result).toEqual({
    messages: [
      { automatic_kind: 'reply', from_address: 'ada@outside.com' },
      { automatic_kind: 'list', from_address: 'bob@outside.com' }
    ],
    replied: [bob],
    statuses: ['contacted', 'replied'],
    waiting: [ada]
  })
})

test('the replied step runs when a delivery finds a save that died after its message row', async () => {
  const result = await run(
    Effect.gen(function* () {
      const contacts = yield* ContactQueries
      const sql = yield* SqlClient

      yield* send('s1', { to: [ada] }, at(1))
      yield* contacts.saveNote(hello, ada, { status: 'contacted' }, chris)

      yield* sql`
        CREATE TRIGGER stop_notes BEFORE UPDATE ON contact_notes
        BEGIN SELECT RAISE(ABORT, 'stopped'); END
      `
      const died = yield* Effect.flip(
        receive({ at: at(2), from: 'ada@outside.com', messageId: 'a1' })
      )
      yield* sql`DROP TRIGGER stop_notes`
      const between = yield* sql<{ status: string }>`SELECT status FROM contact_notes`
      const again = yield* receive({ at: at(2), from: 'ada@outside.com', messageId: 'a1' })

      return {
        again: again._tag,
        between,
        died: died._tag,
        final: yield* sql<{ status: string }>`SELECT status FROM contact_notes`
      }
    })
  )

  expect<unknown>(result).toEqual({
    again: 'AlreadyStored',
    between: [{ status: 'contacted' }],
    died: 'SqlError',
    final: [{ status: 'replied' }]
  })
})

test('saveNote changes only what it is given', async () => {
  const result = await run(
    Effect.gen(function* () {
      const contacts = yield* ContactQueries

      yield* send('s1', { to: [ada] }, at(1))
      yield* contacts.saveNote(hello, ada, { note: 'Met at the fair.', noteUpdatedAt: null }, chris)
      const first = yield* contacts.findContact(hello, ada)
      yield* contacts.saveNote(hello, ada, { status: 'customer' }, chris)

      return { first, second: yield* contacts.findContact(hello, ada) }
    })
  )
  const noteUpdatedAt = Option.getOrThrow(result.first).noteUpdatedAt

  expect<unknown>(result).toEqual({
    first: Option.some(
      contact({
        address: ada,
        lastSentAt: at(1).toISOString(),
        note: 'Met at the fair.',
        noteUpdatedAt: expect.any(String),
        sentCount: 1
      })
    ),
    // A status change leaves the time of the note alone.
    second: Option.some(
      contact({
        address: ada,
        lastSentAt: at(1).toISOString(),
        note: 'Met at the fair.',
        noteUpdatedAt,
        sentCount: 1,
        status: 'customer'
      })
    )
  })
})

test('saveNote writes a note only over the version the writer saw', async () => {
  const result = await run(
    Effect.gen(function* () {
      const contacts = yield* ContactQueries

      yield* send('s1', { to: [ada] }, at(1))

      const first = yield* contacts.saveNote(hello, ada, { note: 'Mine', noteUpdatedAt: null }, chris)
      const seen = Option.getOrThrow(yield* contacts.findContact(hello, ada)).noteUpdatedAt
      const stale = yield* contacts.saveNote(hello, ada, { note: 'Theirs', noteUpdatedAt: null }, chris)
      const current = yield* contacts.saveNote(hello, ada, { note: 'Mine again', noteUpdatedAt: seen }, chris)

      return {
        current,
        first,
        note: Option.getOrThrow(yield* contacts.findContact(hello, ada)).note,
        stale
      }
    })
  )

  expect(result).toEqual({ current: 'saved', first: 'saved', note: 'Mine again', stale: 'changed' })
})

test('findContact is none for an address the mailbox has no mail with', async () => {
  const result = await run(
    Effect.gen(function* () {
      const contacts = yield* ContactQueries

      yield* send('s1', { to: [ada] }, at(1))

      return {
        otherAddress: yield* contacts.findContact(hello, bob),
        otherMailbox: yield* contacts.findContact(billing, ada)
      }
    })
  )

  expect<unknown>(result).toEqual({
    otherAddress: Option.none(),
    otherMailbox: Option.none()
  })
})

test('filters: waiting for a reply, replied and by status', async () => {
  const result = await run(
    Effect.gen(function* () {
      const contacts = yield* ContactQueries
      const carol = decodeEmail('carol@outside.com')
      const dan = decodeEmail('dan@outside.com')

      // Ada: we wrote on day 1, no answer. Bob: we wrote on day 1, he
      // answered. Carol: she wrote first, we answered on day 1. Dan: we wrote
      // on day 9, too recent.
      yield* send('s1', { to: [ada, bob] }, at(1))
      yield* receive({ at: at(2), from: 'bob@outside.com', messageId: 'b1' })
      yield* receive({ at: at(1, 8), from: 'carol@outside.com', messageId: 'c1' })
      yield* send('s2', { to: [carol] }, at(1, 10))
      yield* send('s3', { to: [dan] }, at(9))
      yield* contacts.saveNote(hello, dan, { status: 'interested' }, chris)

      const addresses = (filter: ContactFilter) =>
        Effect.map(list(filter), (page) => page.contacts.map((found) => found.address))

      return {
        replied: yield* addresses({ _tag: 'replied' }),
        status: yield* addresses({ _tag: 'status', status: 'interested' }),
        statusNone: yield* addresses({ _tag: 'status', status: 'none' }),
        waiting: yield* addresses({
          _tag: 'waiting',
          lastSentBefore: at(5).toISOString()
        })
      }
    })
  )

  expect<unknown>(result).toEqual({
    replied: [bob],
    status: [decodeEmail('dan@outside.com')],
    statusNone: [bob, decodeEmail('carol@outside.com'), ada],
    waiting: [decodeEmail('carol@outside.com'), ada]
  })
})

test('search matches address and name, with % and _ as plain characters', async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* receive({ at: at(1), from: 'ada@outside.com', messageId: 'a1', name: 'Ada Lovelace' })
      yield* receive({ at: at(2), from: 'bob_smith@outside.com', messageId: 'b1' })
      yield* receive({ at: at(3), from: 'bobxsmith@outside.com', messageId: 'b2' })

      const addresses = (search: string) =>
        Effect.map(list(all, { search }), (page) => page.contacts.map((found) => found.address))

      return {
        name: yield* addresses('lovelace'),
        percent: yield* addresses('%'),
        underscore: yield* addresses('b_s')
      }
    })
  )

  expect<unknown>(result).toEqual({
    name: [ada],
    percent: [],
    underscore: [decodeEmail('bob_smith@outside.com')]
  })
})

test('listContacts pages 50 at a time, latest mail first', async () => {
  const result = await run(
    Effect.gen(function* () {
      const recipients = Array.from({ length: 55 }, (_, index) =>
        decodeEmail(`person${String(index).padStart(2, '0')}@outside.com`)
      )

      for (const [index, recipient] of recipients.entries()) {
        yield* send(`s${index}`, { to: [recipient] }, new Date(Date.UTC(2026, 10, 1, 0, index)))
      }

      const first = yield* list()
      const second = yield* list(all, { cursor: first.nextCursor ?? '' })

      return {
        first: first.contacts.length,
        firstAddress: first.contacts[0]?.address,
        hasCursor: first.nextCursor !== null,
        second: second.contacts.map((found) => found.address),
        secondCursor: second.nextCursor
      }
    })
  )

  expect<unknown>(result).toEqual({
    first: 50,
    firstAddress: 'person54@outside.com',
    hasCursor: true,
    second: [
      'person04@outside.com',
      'person03@outside.com',
      'person02@outside.com',
      'person01@outside.com',
      'person00@outside.com'
    ],
    secondCursor: null
  })
})

test('threadsOf gives the threads with mail to or from the address, newest first', async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* send('s1', { to: [ada] }, at(1))
      yield* send('s2', { to: [bob] }, at(2))
      yield* receive({ at: at(3), from: 'ada@outside.com', messageId: 'a1' })

      return yield* (yield* ContactQueries).threadsOf(hello, ada)
    })
  )

  expect<unknown>(result).toEqual([
    {
      id: expect.any(String),
      isRead: false,
      lastMessageAt: at(3).toISOString(),
      subject: 'Hello'
    },
    {
      id: 'thread-s1',
      isRead: true,
      lastMessageAt: at(1).toISOString(),
      subject: 'Hello'
    }
  ])
})

test('countNewAddressesSince counts addresses first written to by the mailbox since then', async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* receive({ at: at(1), from: 'ada@outside.com', messageId: 'a1' })
      yield* send('s1', { to: [ada, bob] }, at(2, 10))
      yield* send('s2', { to: [decodeEmail('carol@outside.com')] }, at(1))
      yield* send('s3', { to: [decodeEmail('carol@outside.com')] }, at(2, 11))
      yield* send('s4', { to: [decodeEmail('dan@outside.com')] }, at(2, 12), 'draft')

      return yield* (yield* ContactQueries).countNewAddressesSince(
        hello,
        at(2, 0).toISOString()
      )
    })
  )

  // Bob only: Ada wrote first, Carol was written to before, Dan's mail is a
  // draft.
  expect(result).toEqual(1)
})

test('the backfill statement in the migration finds the parties of stored mail', async () => {
  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const source = yield* Effect.promise(() =>
        Bun.file(new URL('../../migrations/0001_initial.sql', import.meta.url)).text()
      )
      const backfill = source
        .split('-- statement-breakpoint')
        .find((statement) => statement.includes('INSERT OR IGNORE INTO message_parties'))

      yield* receive({ at: at(1), from: 'ada@outside.com', messageId: 'a1', name: 'Ada' })
      yield* send('s1', { cc: [ada, billing], to: [bob, ada] }, at(2))
      yield* send('d1', { to: [bob] }, at(3), 'draft')
      yield* sql`DELETE FROM message_parties`
      yield* sql.unsafe(backfill ?? '')

      return yield* sql<{
        address: string
        counts: number
        direction: string
        mailbox_address: string
        message_id: string
        name: string | null
        sent_or_received_at: string
      }>`
        SELECT message_id, mailbox_address, address, name, direction, counts,
          sent_or_received_at
        FROM message_parties
        ORDER BY address, direction, counts
      `
    })
  )

  expect<unknown>(result).toEqual([
    {
      address: 'ada@outside.com',
      counts: 1,
      direction: 'from',
      mailbox_address: 'hello@acme.dev',
      message_id: expect.any(String),
      name: 'Ada',
      sent_or_received_at: at(1).toISOString()
    },
    {
      address: 'ada@outside.com',
      counts: 1,
      direction: 'to',
      mailbox_address: 'hello@acme.dev',
      message_id: 's1',
      name: null,
      sent_or_received_at: at(2).toISOString()
    },
    {
      address: 'bob@outside.com',
      counts: 0,
      direction: 'to',
      mailbox_address: 'hello@acme.dev',
      message_id: 'd1',
      name: null,
      sent_or_received_at: expect.any(String)
    },
    {
      address: 'bob@outside.com',
      counts: 1,
      direction: 'to',
      mailbox_address: 'hello@acme.dev',
      message_id: 's1',
      name: null,
      sent_or_received_at: at(2).toISOString()
    }
  ])
})
