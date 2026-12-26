import { EmailAddress } from '@couriercrow/core'
import { Effect, Layer, Logger, Schema, Scope } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'

import { DeliveryProblemQueries } from '../database/delivery-problem-queries'
import { DirectoryRepository } from '../database/directory-repository'
import { ReadingQueries } from '../database/reading-queries'
import { SendingQueries } from '../database/sending-queries'
import { seedExampleDirectory, TestDatabase } from '../database/test-database'
import { ThreadRepository } from '../database/thread-repository'
import { TransactionalQueries } from '../database/transactional-queries'
import type { Caller } from '../identity/identity'
import { receiveMail } from '../receiving/receive-mail'
import { MailSenderRecording } from '../sending/mail-sender'
import { RawMailStoreMemory } from '../storage/raw-mail-store'
import { makeWebHandler } from '../web-handler'
import type { ApiServices } from '../web-handler'
import { IdentityFixed } from './identity-fixed'
import { OutreachServices } from './outreach-services'
import { SeriesServicesWithoutKey } from './series-services'

// The example directory with every handler, for the tests of snippets and
// contacts. Mail is stored through the real receiving and sending code.

const decodeEmail = Schema.decodeUnknownSync(EmailAddress)

export const chris: Caller = { _tag: 'Person', email: decodeEmail('chris@example.com') }
export const sam: Caller = { _tag: 'Person', email: decodeEmail('sam@example.com') }

const baseLayer = Layer.mergeAll(
  DeliveryProblemQueries.layer,
  DirectoryRepository.layer,
  MailSenderRecording,
  RawMailStoreMemory,
  ReadingQueries.layer,
  SendingQueries.layer,
  OutreachServices,
  SeriesServicesWithoutKey,
  ThreadRepository.layer,
  TransactionalQueries.layer
).pipe(Layer.provideMerge(TestDatabase))

export type OutreachWorldServices = Layer.Success<typeof baseLayer>

export type Answer = { body: unknown; status: number }

export async function setupOutreach() {
  const scope = await Effect.runPromise(Scope.make())
  const context = await Effect.runPromise(Layer.buildWithScope(baseLayer, scope))

  async function run<Value, Failure>(
    program: Effect.Effect<Value, Failure, OutreachWorldServices>
  ): Promise<Value> {
    return Effect.runPromise(
      program.pipe(Effect.provideContext(context)) as Effect.Effect<Value, Failure, never>
    )
  }

  await run(seedExampleDirectory)

  async function request(
    caller: Caller,
    method: string,
    path: string,
    body?: unknown
  ): Promise<Response> {
    const services = Layer.merge(
      Layer.succeedContext(context),
      Layer.merge(IdentityFixed(caller), Logger.layer([Logger.make(() => undefined)]))
    ) as Layer.Layer<ApiServices>

    return makeWebHandler(services).handler(
      new Request(`https://mail.acme.dev${path}`, {
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
        method
      })
    )
  }

  async function json(
    caller: Caller,
    method: string,
    path: string,
    body?: unknown
  ): Promise<Answer> {
    const response = await request(caller, method, path, body)
    const text = await response.text()

    return { body: text === '' ? null : JSON.parse(text), status: response.status }
  }

  const archive = (address: string) =>
    run(
      Effect.gen(function* () {
        yield* (yield* DirectoryRepository).applyChanges([
          { _tag: 'ArchiveMailbox', address: decodeEmail(address) }
        ])
      })
    )

  // Mail from an outside address to a mailbox, through the receiving code.
  const receive = (options: {
    at: Date
    from: string
    messageId: string
    name?: string
    to?: string
  }) => {
    const from =
      options.name === undefined ? options.from : `${options.name} <${options.from}>`
    const raw = new TextEncoder().encode(
      [
        `From: ${from}`,
        `To: ${options.to ?? 'hello@acme.dev'}`,
        'Subject: Hello',
        `Message-ID: <${options.messageId}@outside.com>`,
        `Date: ${options.at.toUTCString()}`,
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Hi.',
        ''
      ].join('\r\n')
    )

    return run(
      receiveMail({
        raw,
        receivedAt: options.at,
        recipient: options.to ?? 'hello@acme.dev',
        sender: options.from,
        trustedAuthenticationHost: null
      })
    )
  }

  // A mail written and sent through the API. The send happens now, by the
  // clock.
  const send = async (options: { from?: string; to: readonly string[] }) => {
    const draft = await json(chris, 'POST', `/api/mailboxes/${options.from ?? 'hello@acme.dev'}/drafts`, {
      attachmentIds: [],
      cc: [],
      subject: 'Hello',
      text: 'Hi.',
      to: options.to
    })
    const id = (draft.body as { id: string }).id
    const sent = await json(chris, 'POST', `/api/drafts/${id}/send`)

    if (sent.status !== 200) {
      throw new Error(`The send failed: ${JSON.stringify(sent.body)}`)
    }

    return sent.body as { id: string; threadId: string }
  }

  const sql = <Value>(statement: (client: SqlClient) => Effect.Effect<Value, unknown>) =>
    run(
      Effect.gen(function* () {
        return yield* statement(yield* SqlClient)
      })
    )

  return { archive, context, json, receive, request, run, send, sql }
}
