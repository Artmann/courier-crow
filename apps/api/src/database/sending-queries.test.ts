import { expect, test } from 'bun:test'
import { EmailAddress } from '@couriercrow/core'
import type { MessageId, ThreadId } from '@couriercrow/core'
import { Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'

import { DirectoryRepository } from './directory-repository'
import { SendingQueries } from './sending-queries'
import { seedExampleDirectory, TestDatabase } from './test-database'
import { ThreadRepository } from './thread-repository'

const layer = Layer.mergeAll(
  DirectoryRepository.layer,
  SendingQueries.layer,
  ThreadRepository.layer
).pipe(Layer.provideMerge(TestDatabase))

const decodeEmail = Schema.decodeUnknownSync(EmailAddress)
const billing = decodeEmail('billing@acme.dev')
const hello = decodeEmail('hello@acme.dev')
const lee = decodeEmail('sam@lee.co')
const queuedAt = '2026-11-24T10:00:00.000Z'

function run<Value, Failure>(
  program: Effect.Effect<
    Value,
    Failure,
    DirectoryRepository | SendingQueries | SqlClient | ThreadRepository
  >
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

const saveDraft = Effect.gen(function* () {
  const threads = yield* ThreadRepository

  yield* threads.saveMessage(
    {
      cc: [],
      from: { address: hello, name: 'Chris' },
      id: 'draft-1' as MessageId,
      mailbox: hello,
      state: 'draft',
      subject: 'Hello',
      text: 'Hi',
      threadId: 'thread-1' as ThreadId,
      to: [lee]
    },
    {
      attachments: [],
      authentication: null,
      createdBy: decodeEmail('chris@example.com'),
      inReplyTo: '<a@x>',
      rawKey: null,
      references: ['<a@x>'],
      rfcMessageId: null
    }
  )
})

function upload(id: string, mailbox: typeof hello) {
  return {
    contentType: 'text/plain',
    filename: `${id}.txt`,
    id,
    mailbox,
    sizeInBytes: 4,
    storageKey: `attachments/${mailbox}/uploads/${id}`,
    uploadedAt: queuedAt
  }
}

test('finds a message in any state with its attachments', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* SendingQueries

      yield* saveDraft
      yield* queries.saveUpload(upload('file-1', hello))
      yield* queries.replaceDraftAttachments('draft-1', hello, ['file-1'])

      return {
        found: yield* queries.findOutgoing('draft-1'),
        missing: yield* queries.findOutgoing('nothing')
      }
    })
  )

  expect<unknown>(result.missing).toEqual(Option.none())
  expect<unknown>(result.found).toEqual(
    Option.some({
      attachments: [
        {
          contentType: 'text/plain',
          filename: 'file-1.txt',
          id: 'file-1',
          sizeInBytes: 4,
          storageKey: 'attachments/hello@acme.dev/uploads/file-1'
        }
      ],
      cc: [],
      createdAt: expect.any(String),
      createdBy: 'chris@example.com',
      failureReason: null,
      from: { address: 'hello@acme.dev', name: 'Chris' },
      id: 'draft-1',
      inReplyTo: '<a@x>',
      isOutcomeUncertain: false,
      mailbox: 'hello@acme.dev',
      queuedAt: null,
      references: ['<a@x>'],
      replyTo: [],
      rfcMessageId: null,
      sentAt: null,
      state: 'draft',
      subject: 'Hello',
      text: 'Hi',
      threadId: 'thread-1',
      to: ['sam@lee.co']
    })
  )
})

test('only one caller moves a draft to queued', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* SendingQueries

      yield* saveDraft

      const first = yield* queries.moveToQueued('draft-1', 'draft', true, queuedAt)
      const second = yield* queries.moveToQueued(
        'draft-1',
        'draft',
        true,
        '2026-11-24T10:01:00.000Z'
      )
      const retry = yield* queries.moveToQueued('draft-1', 'failed', true, queuedAt)
      const row = yield* queries.findOutgoing('draft-1')

      return {
        first,
        retry,
        row: Option.map(row, (found) => [found.state, found.queuedAt]),
        second
      }
    })
  )

  expect<unknown>(result).toEqual({
    first: true,
    retry: false,
    row: Option.some(['queued', queuedAt]),
    second: false
  })
})

test('a draft is edited, a queued message is not', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* SendingQueries
      const content = { cc: [], subject: 'New', text: 'Changed', to: [lee] }

      yield* saveDraft

      const edited = yield* queries.updateDraft('draft-1', content)

      yield* queries.moveToQueued('draft-1', 'draft', true, queuedAt)

      const late = yield* queries.updateDraft('draft-1', {
        ...content,
        text: 'Too late'
      })
      const row = yield* queries.findOutgoing('draft-1')

      return {
        edited,
        late,
        text: Option.map(row, (found) => `${found.subject}/${found.text}`)
      }
    })
  )

  expect<unknown>(result).toEqual({
    edited: true,
    late: false,
    text: Option.some('New/Changed')
  })
})

test('an upload is available to its own mailbox until another message has it', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* SendingQueries

      yield* saveDraft
      yield* queries.saveUpload(upload('file-1', hello))
      yield* queries.saveUpload(upload('file-2', billing))

      const ids = ['file-1', 'file-2', 'file-3']
      const before = yield* queries.findAvailableUploads(hello, 'draft-1', ids)

      yield* queries.replaceDraftAttachments('draft-1', hello, ['file-1', 'file-2'])

      const forDraft = yield* queries.findAvailableUploads(hello, 'draft-1', ids)
      const forOther = yield* queries.findAvailableUploads(hello, 'draft-2', ids)

      return {
        before: before.map((found) => found.id),
        forDraft: forDraft.map((found) => found.id),
        forOther: forOther.map((found) => found.id)
      }
    })
  )

  expect(result).toEqual({
    before: ['file-1'],
    forDraft: ['file-1'],
    forOther: []
  })
})

test('replacing the attachments of a draft lets go of the ones left out', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* SendingQueries

      yield* saveDraft
      yield* queries.saveUpload(upload('file-1', hello))
      yield* queries.saveUpload(upload('file-2', hello))
      const both = yield* queries.replaceDraftAttachments('draft-1', hello, [
        'file-1',
        'file-2'
      ])
      const dropOne = yield* queries.replaceDraftAttachments('draft-1', hello, [
        'file-2'
      ])

      const one = yield* queries.findOutgoing('draft-1')

      const dropAll = yield* queries.replaceDraftAttachments('draft-1', hello, [])

      const none = yield* queries.findOutgoing('draft-1')

      return {
        both,
        dropAll,
        dropOne,
        none: Option.map(none, (found) => found.attachments.length),
        one: Option.map(one, (found) => found.attachments.map((file) => file.id))
      }
    })
  )

  expect<unknown>(result).toEqual({
    both: { deletedKeys: [], isApplied: true },
    dropAll: {
      deletedKeys: ['attachments/hello@acme.dev/uploads/file-2'],
      isApplied: true
    },
    dropOne: {
      deletedKeys: ['attachments/hello@acme.dev/uploads/file-1'],
      isApplied: true
    },
    none: Option.some(0),
    one: Option.some(['file-2'])
  })
})

test('the attachments of a message that is no longer a draft cannot be replaced', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* SendingQueries

      yield* saveDraft
      yield* queries.saveUpload(upload('file-1', hello))
      yield* queries.saveUpload(upload('file-2', hello))
      yield* queries.replaceDraftAttachments('draft-1', hello, ['file-1'])
      yield* queries.moveToQueued('draft-1', 'draft', true, queuedAt)

      const replaced = yield* queries.replaceDraftAttachments('draft-1', hello, [
        'file-2'
      ])
      const emptied = yield* queries.replaceDraftAttachments('draft-1', hello, [])
      const row = yield* queries.findOutgoing('draft-1')

      return {
        attachments: Option.map(row, (found) =>
          found.attachments.map((file) => file.id)
        ),
        emptied,
        replaced
      }
    })
  )

  expect<unknown>(result).toEqual({
    attachments: Option.some(['file-1']),
    emptied: { deletedKeys: [], isApplied: false },
    replaced: { deletedKeys: [], isApplied: false }
  })
})

test('an unconfirmed claim of a failed message that is uncertain does not move it', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* SendingQueries
      const threads = yield* ThreadRepository

      yield* threads.saveMessage(
        {
          cc: [],
          from: { address: hello, name: 'Chris' },
          id: 'failed-1' as MessageId,
          mailbox: hello,
          reason: 'no answer',
          state: 'failed',
          subject: 'Hello',
          text: 'Hi',
          threadId: 'thread-2' as ThreadId,
          to: [lee]
        },
        {
          attachments: [],
          authentication: null,
          createdBy: null,
          inReplyTo: null,
          isOutcomeUncertain: true,
          rawKey: null,
          references: [],
          rfcMessageId: null
        }
      )

      const unconfirmed = yield* queries.moveToQueued(
        'failed-1',
        'failed',
        false,
        queuedAt
      )
      const before = yield* queries.findOutgoing('failed-1')
      const confirmed = yield* queries.moveToQueued(
        'failed-1',
        'failed',
        true,
        queuedAt
      )

      return {
        before: Option.map(before, (found) => found.state),
        confirmed,
        unconfirmed
      }
    })
  )

  expect<unknown>(result).toEqual({
    before: Option.some('failed'),
    confirmed: true,
    unconfirmed: false
  })
})

test('an unconfirmed claim of a failed message that is certain moves it', async () => {
  const result = await run(
    Effect.gen(function* () {
      const queries = yield* SendingQueries
      const threads = yield* ThreadRepository

      yield* threads.saveMessage(
        {
          cc: [],
          from: { address: hello, name: 'Chris' },
          id: 'failed-1' as MessageId,
          mailbox: hello,
          reason: 'refused',
          state: 'failed',
          subject: 'Hello',
          text: 'Hi',
          threadId: 'thread-2' as ThreadId,
          to: [lee]
        },
        {
          attachments: [],
          authentication: null,
          createdBy: null,
          inReplyTo: null,
          rawKey: null,
          references: [],
          rfcMessageId: null
        }
      )

      return yield* queries.moveToQueued('failed-1', 'failed', false, queuedAt)
    })
  )

  expect(result).toEqual(true)
})
