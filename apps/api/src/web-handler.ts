import { Effect, Layer } from 'effect'
import { HttpRouter, HttpServer, HttpServerResponse } from 'effect/http'
import { HttpApiBuilder, HttpApiError } from 'effect/http-api'

import { AdministrationHandlers } from './administration/administration-handlers'
import { Api } from './api'
import { ContactsHandlers } from './contacts/contacts-handlers'
import { ContactQueries } from './database/contact-queries'
import type { DeliveryProblemQueries } from './database/delivery-problem-queries'
import { DirectoryRepository } from './database/directory-repository'
import { ReadingQueries } from './database/reading-queries'
import { SendingQueries } from './database/sending-queries'
import { SeriesQueries } from './database/series-queries'
import { SnippetQueries } from './database/snippet-queries'
import { ThreadRepository } from './database/thread-repository'
import { TransactionalQueries } from './database/transactional-queries'
import { Identity } from './identity/identity'
import { ReadingHandlers } from './reading/reading-handlers'
import { MailSender } from './sending/mail-sender'
import { SendingHandlers } from './sending/sending-handlers'
import { AppSeriesHandlers } from './series/app-series-handlers'
import { SeriesHandlers } from './series/series-handlers'
import { SeriesSender } from './series/series-sender'
import { SnippetsHandlers } from './snippets/snippets-handlers'
import { RawMailStore } from './storage/raw-mail-store'
import { AppLogHandlers } from './transactional/app-log-handlers'
import { TransactionalHandlers } from './transactional/transactional-handlers'

// What the handlers of every group read from.
export type ApiServices =
  | ContactQueries
  | DeliveryProblemQueries
  | DirectoryRepository
  | Identity
  | MailSender
  | RawMailStore
  | ReadingQueries
  | SendingQueries
  | SeriesQueries
  | SeriesSender
  | SnippetQueries
  | ThreadRepository
  | TransactionalQueries

export const badRequestMessage =
  'That request is not valid. Check the address and try again.'

// A path, query or body the API cannot read would get an empty 400 from the
// router. It gets a 400 with a message instead, like the other errors.
const badRequestMessages = HttpRouter.middleware(
  (httpEffect) =>
    Effect.catchCause(httpEffect, (cause) =>
      cause.reasons.some(
        (reason) =>
          (reason._tag === 'Fail' &&
            HttpApiError.HttpApiSchemaError.is(reason.error)) ||
          (reason._tag === 'Die' &&
            HttpApiError.HttpApiSchemaError.is(reason.defect))
      )
        ? Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { message: badRequestMessage },
              { status: 400 }
            )
          )
        : Effect.failCause(cause)
    ),
  { global: true }
)

// Builds the web-standard handler that a Worker's fetch calls. The caller owns
// the services: the Worker provides D1, R2 and the Access check, tests provide
// an in-memory database and a fixed identity.
export function makeWebHandler<Failure>(
  services: Layer.Layer<ApiServices, Failure>
) {
  const routes = HttpApiBuilder.layer(Api).pipe(
    Layer.provide(AdministrationHandlers),
    Layer.provide(AppLogHandlers),
    Layer.provide(AppSeriesHandlers),
    Layer.provide(ContactsHandlers),
    Layer.provide(ReadingHandlers),
    Layer.provide(SendingHandlers),
    Layer.provide(SeriesHandlers),
    Layer.provide(SnippetsHandlers),
    Layer.provide(TransactionalHandlers),
    Layer.provide(services)
  )

  return HttpRouter.toWebHandler(
    Layer.mergeAll(routes, badRequestMessages).pipe(
      Layer.provide(HttpServer.layerServices)
    ),
    { disableLogger: true }
  )
}
