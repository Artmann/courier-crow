import { DomainName, EmailAddress } from '@couriercrow/core'
import { Effect, Layer, Logger, Option, Schema, Scope } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'

import { DeliveryProblemQueries } from '../database/delivery-problem-queries'
import { DirectoryRepository } from '../database/directory-repository'
import { ReadingQueries } from '../database/reading-queries'
import { SendingQueries } from '../database/sending-queries'
import { SeriesQueries } from '../database/series-queries'
import { seedExampleDirectory, TestDatabase } from '../database/test-database'
import { ThreadRepository } from '../database/thread-repository'
import { TransactionalQueries } from '../database/transactional-queries'
import type { Caller } from '../identity/identity'
import { MailSenderRecording, SentMailLog } from '../sending/mail-sender'
import { SeriesSenderFrom, SeriesSenderMissing } from '../series/series-sender'
import { RawMailStore, RawMailStoreMemory } from '../storage/raw-mail-store'
import { makeWebHandler } from '../web-handler'
import type { ApiServices } from '../web-handler'
import { IdentityFixed } from './identity-fixed'
import { OutreachServices } from './outreach-services'

// A database with the example directory and two apps, for the tests of
// series: shop has series and sends them from hello@acme.dev; blog has none.

const decodeDomain = Schema.decodeUnknownSync(DomainName)
const decodeEmail = Schema.decodeUnknownSync(EmailAddress)

export const shop: Caller = { _tag: 'SendingApp', name: 'shop' }
export const blog: Caller = { _tag: 'SendingApp', name: 'blog' }
export const chris: Caller = { _tag: 'Person', email: decodeEmail('chris@example.com') }
export const sam: Caller = { _tag: 'Person', email: decodeEmail('sam@example.com') }

function baseLayer(isKeySet: boolean) {
  return Layer.mergeAll(
    DeliveryProblemQueries.layer,
    DirectoryRepository.layer,
    OutreachServices,
    RawMailStoreMemory,
    ReadingQueries.layer,
    SendingQueries.layer,
    SeriesQueries.layer,
    ThreadRepository.layer,
    TransactionalQueries.layer,
    isKeySet
      ? SeriesSenderFrom.pipe(Layer.provideMerge(MailSenderRecording))
      : Layer.mergeAll(SeriesSenderMissing, MailSenderRecording)
  ).pipe(Layer.provideMerge(TestDatabase))
}

export type SeriesWorldServices = Layer.Success<ReturnType<typeof baseLayer>>

export type Answer = { body: Record<string, unknown>; status: number }

const acme = decodeDomain('acme.dev')
const hello = decodeEmail('hello@acme.dev')

const seedApps = (withProvider: boolean) =>
  Effect.gen(function* () {
    yield* seedExampleDirectory
    yield* (yield* DirectoryRepository).applyChanges([
      { _tag: 'AddApp', domain: acme, name: 'blog' },
      { _tag: 'AddApp', domain: acme, name: 'shop' },
      ...(withProvider
        ? [{ _tag: 'SetSeriesProvider' as const, provider: 'resend' as const }]
        : []),
      {
        _tag: 'SetAppSeries',
        name: 'shop',
        series: { from: hello, postalAddress: 'Acme, 1 Main St, Dublin' }
      },
      { _tag: 'SetAppSenders', name: 'blog', senders: [decodeEmail('news@acme.dev')] },
      { _tag: 'SetAppSenders', name: 'shop', senders: [hello] },
      { _tag: 'SetAppViewers', name: 'shop', viewers: [decodeEmail('chris@example.com')] },
      { _tag: 'SetAppClient', clientId: 'blog-client', name: 'blog' },
      { _tag: 'SetAppClient', clientId: 'shop-client', name: 'shop' }
    ])
  })

export async function setupSeries(
  options: { isKeySet?: boolean; withProvider?: boolean } = {}
) {
  const scope = await Effect.runPromise(Scope.make())
  const context = await Effect.runPromise(
    Layer.buildWithScope(baseLayer(options.isKeySet ?? true), scope)
  )

  async function run<Value, Failure>(
    program: Effect.Effect<Value, Failure, SeriesWorldServices>
  ): Promise<Value> {
    return Effect.runPromise(
      program.pipe(Effect.provideContext(context)) as Effect.Effect<Value, Failure, never>
    )
  }

  await run(seedApps(options.withProvider ?? true))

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

  const sql = <Value>(statement: (client: SqlClient) => Effect.Effect<Value, unknown>) =>
    run(
      Effect.gen(function* () {
        return yield* statement(yield* SqlClient)
      })
    )

  const enrollments = () =>
    sql(
      (client) => client<Record<string, unknown>>`
        SELECT app_name, key, series_name, to_address, domain, state, body_expired,
          ended_at IS NOT NULL AS has_ended
        FROM enrollments ORDER BY created_at, id
      `
    )

  const steps = () =>
    sql(
      (client) => client<Record<string, unknown>>`
        SELECT enrollment_id, position, subject, state, outcome_uncertain, failure_reason
        FROM enrollment_steps ORDER BY enrollment_id, position
      `
    )

  const stored = (key: string) =>
    run(
      Effect.gen(function* () {
        const body = yield* (yield* RawMailStore).get(key)

        return Option.isNone(body)
          ? null
          : yield* Effect.promise(() => new Response(body.value).text())
      })
    )

  const sent = () =>
    run(
      Effect.gen(function* () {
        return yield* (yield* SentMailLog).mails
      })
    )

  const failWith = (
    reason: string | null,
    kind: 'blocked' | 'refused' | 'uncertain' = 'refused'
  ) =>
    run(
      Effect.gen(function* () {
        yield* (yield* SentMailLog).failWith(reason, kind)
      })
    )

  const duringSend = (effect: Effect.Effect<void> | null) =>
    run(
      Effect.gen(function* () {
        yield* (yield* SentMailLog).duringSend(effect)
      })
    )

  const enroll = (body: Record<string, unknown>, caller: Caller = shop) =>
    json(caller, 'POST', '/api/series/enrollments', body)

  return {
    context,
    duringSend,
    enroll,
    enrollments,
    failWith,
    json,
    request,
    run,
    sent,
    sql,
    steps,
    stored
  }
}

export const onboarding = {
  key: 'onboarding-kim',
  series: 'onboarding',
  steps: [
    { after: '0 minutes', html: '<p>Welcome</p>', subject: 'Welcome', text: 'Welcome' },
    { after: '3 days', html: '<p>Tips</p>', subject: 'Three tips', text: 'Tips' },
    { after: '7 days', html: '', subject: 'How is it going?', text: 'Check-in' }
  ],
  to: 'Kim@Example.com'
}
