import { expect, test } from 'bun:test'
import { EmailAddress } from '@couriercrow/core'
import type { MessageId, ThreadId } from '@couriercrow/core'
import { Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'

import { DeliveryProblemQueries } from './delivery-problem-queries'
import type { NewDeliveryProblem } from './delivery-problem-queries'
import { DirectoryRepository } from './directory-repository'
import { seedExampleDirectory, TestDatabase } from './test-database'
import { ThreadRepository } from './thread-repository'
import { TransactionalQueries } from './transactional-queries'

const decodeEmail = Schema.decodeUnknownSync(EmailAddress)
const anna = 'anna@example.com' as EmailAddress
const layer = Layer.mergeAll(
  DeliveryProblemQueries.layer,
  DirectoryRepository.layer,
  ThreadRepository.layer,
  TransactionalQueries.layer
).pipe(Layer.provideMerge(TestDatabase))

type Services = Layer.Success<typeof layer>

function run<Value, Failure>(
  program: Effect.Effect<Value, Failure, Services>
): Promise<Value> {
  return Effect.runPromise(
    Effect.scoped(
      seedExampleDirectory.pipe(Effect.andThen(program), Effect.provide(layer))
    ) as Effect.Effect<Value, Failure, never>
  )
}

const bounced: NewDeliveryProblem = {
  detail: '550 5.1.1 User unknown',
  isPermanent: true,
  kind: 'bounced',
  occurredAt: '2026-12-26T10:00:00.000Z',
  providerMessageId: '<one@acme.dev>',
  recipient: anna
}

const bouncedRow = {
  detail: '550 5.1.1 User unknown',
  is_permanent: 1,
  kind: 'bounced',
  occurred_at: '2026-12-26T10:00:00.000Z',
  provider_message_id: '<one@acme.dev>',
  recipient: 'anna@example.com'
}

// A sent message in a thread that was read and archived.
const sentMessage = Effect.gen(function* () {
  const threads = yield* ThreadRepository

  yield* threads.saveMessage(
    {
      cc: [],
      from: { address: decodeEmail('hello@acme.dev'), name: 'Chris' },
      id: 'message-1' as MessageId,
      mailbox: decodeEmail('hello@acme.dev'),
      providerMessageId: '<one@acme.dev>',
      sentAt: new Date('2026-12-26T09:59:00Z'),
      state: 'sent',
      subject: 'Hello',
      text: 'Hi',
      threadId: 'thread-1' as ThreadId,
      to: [anna]
    },
    {
      attachments: [],
      authentication: null,
      createdBy: null,
      inReplyTo: null,
      rawKey: null,
      references: [],
      rfcMessageId: '<one@acme.dev>'
    }
  )
  yield* threads.setFlags('thread-1' as ThreadId, { isArchived: true, isRead: true })
})

const threadFlags = SqlClient.use(
  (sql) => sql`SELECT id, is_archived, is_read FROM threads`
)

const problems = SqlClient.use(
  (sql) => sql`SELECT * FROM delivery_problems ORDER BY provider_message_id, recipient`
)

function record(problem: NewDeliveryProblem) {
  return DeliveryProblemQueries.use((queries) => queries.record(problem))
}

test('stores one row for the same event twice', async () => {
  const rows = await run(
    Effect.gen(function* () {
      yield* record(bounced)
      yield* record(bounced)

      return yield* problems
    })
  )

  expect(rows).toEqual([bouncedRow])
})

test('a later problem replaces an earlier one, and an earlier one does not replace it', async () => {
  const complained: NewDeliveryProblem = {
    ...bounced,
    detail: null,
    isPermanent: false,
    kind: 'complained',
    occurredAt: '2026-12-26T11:00:00.000Z'
  }
  const rows = await run(
    Effect.gen(function* () {
      yield* record(bounced)
      yield* record(complained)
      yield* record(bounced)

      return yield* problems
    })
  )

  expect(rows).toEqual([
    {
      ...bouncedRow,
      detail: null,
      is_permanent: 0,
      kind: 'complained',
      occurred_at: '2026-12-26T11:00:00.000Z'
    }
  ])
})

test('stores the recipient in lower case', async () => {
  const rows = await run(
    Effect.gen(function* () {
      yield* record({ ...bounced, recipient: 'Anna@Example.com' as EmailAddress })
      yield* record(bounced)

      return yield* problems
    })
  )

  expect(rows).toEqual([bouncedRow])
})

test('cuts the detail at 500 characters and removes control characters', async () => {
  const rows = await run(
    Effect.gen(function* () {
      yield* record({ ...bounced, detail: `550\r\n\u0000no ${'😀'.repeat(600)}` })

      return yield* problems
    })
  )

  expect(rows).toEqual([{ ...bouncedRow, detail: `550 no ${'😀'.repeat(493)}` }])
})

test('marks the thread unread and takes it out of the archive', async () => {
  const rows = await run(
    Effect.gen(function* () {
      yield* sentMessage
      yield* record(bounced)

      return yield* threadFlags
    })
  )

  expect(rows).toEqual([{ id: 'thread-1', is_archived: 0, is_read: 0 }])
})

test('leaves a thread that was read again alone when an event repeats or comes late', async () => {
  const rows = await run(
    Effect.gen(function* () {
      yield* sentMessage
      yield* record(bounced)
      yield* (yield* ThreadRepository).setFlags('thread-1' as ThreadId, {
        isArchived: true,
        isRead: true
      })
      yield* record(bounced)
      yield* record({ ...bounced, kind: 'failed', occurredAt: '2026-12-26T09:00:00.000Z' })

      return yield* threadFlags
    })
  )

  expect(rows).toEqual([{ id: 'thread-1', is_archived: 1, is_read: 1 }])
})

test('stores a problem that has no message yet, and marks no thread', async () => {
  const other = { ...bounced, providerMessageId: '<other@acme.dev>' }
  const result = await run(
    Effect.gen(function* () {
      yield* sentMessage
      yield* record(other)

      return { problems: yield* problems, threads: yield* threadFlags }
    })
  )

  expect(result).toEqual({
    problems: [{ ...bouncedRow, provider_message_id: '<other@acme.dev>' }],
    threads: [{ id: 'thread-1', is_archived: 1, is_read: 1 }]
  })
})

test('finds the problems of messages by their provider ids, ordered by recipient', async () => {
  const { providerMessageId, ...problem } = bounced
  const zoe = 'zoe@example.com' as EmailAddress
  const found = await run(
    Effect.gen(function* () {
      const queries = yield* DeliveryProblemQueries

      yield* record({ ...bounced, recipient: zoe })
      yield* record(bounced)
      yield* record({ ...bounced, providerMessageId: '<other@acme.dev>' })

      return {
        none: yield* queries.findByProviderIds([]),
        some: yield* queries.findByProviderIds([providerMessageId, '<unknown@acme.dev>'])
      }
    })
  )

  expect(found).toEqual({
    none: new Map(),
    some: new Map([[providerMessageId, [problem, { ...problem, recipient: zoe }]]])
  })
})

test('removes old problems without a message, and keeps those of mailbox and app mail', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* DeliveryProblemQueries
      const transactional = yield* TransactionalQueries
      const time = '2026-12-26T09:00:00.000Z'

      yield* sentMessage
      yield* transactional.claim({
        appName: 'shop',
        contentHash: 'hash',
        from: decodeEmail('no-reply@acme.dev'),
        id: 'app-message',
        idempotencyKey: 'key',
        queuedAt: time,
        replyTo: null,
        subject: 'Welcome',
        templateName: 'welcome',
        to: anna
      })
      yield* transactional.markSent('app-message', '<app@acme.dev>', time, time)

      for (const id of ['<app@acme.dev>', '<old-1@acme.dev>', '<old-2@acme.dev>', '<one@acme.dev>']) {
        yield* record({ ...bounced, providerMessageId: id })
      }

      yield* record({
        ...bounced,
        occurredAt: '2026-12-26T12:00:00.000Z',
        providerMessageId: '<recent@acme.dev>'
      })

      const before = '2026-12-26T11:00:00.000Z'

      return {
        left: ((yield* problems) as { provider_message_id: string }[]).length,
        removed: [
          yield* queries.removeUnmatched(before, 1),
          yield* queries.removeUnmatched(before, 500)
        ],
        stays: ((yield* problems) as { provider_message_id: string }[]).map(
          (row) => row.provider_message_id
        )
      }
    })
  )

  expect(result).toEqual({
    left: 5,
    removed: [1, 1],
    stays: ['<app@acme.dev>', '<one@acme.dev>', '<recent@acme.dev>']
  })
})
