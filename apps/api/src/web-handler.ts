import { Layer } from 'effect'
import { HttpRouter, HttpServer } from 'effect/http'
import { HttpApiBuilder } from 'effect/http-api'

import { Api } from './api'
import { DirectoryRepository } from './database/directory-repository'
import { ReadingQueries } from './database/reading-queries'
import { ThreadRepository } from './database/thread-repository'
import { Identity } from './identity/identity'
import { ReadingHandlers } from './reading/reading-handlers'
import { RawMailStore } from './storage/raw-mail-store'

// What the handlers of every group read from.
export type ApiServices =
  | DirectoryRepository
  | Identity
  | RawMailStore
  | ReadingQueries
  | ThreadRepository

// Builds the web-standard handler that a Worker's fetch calls. The caller owns
// the services: the Worker provides D1, R2 and the Access check, tests provide
// an in-memory database and a fixed identity.
export function makeWebHandler<Failure>(
  services: Layer.Layer<ApiServices, Failure>
) {
  const routes = HttpApiBuilder.layer(Api).pipe(
    Layer.provide(ReadingHandlers),
    Layer.provide(services)
  )

  return HttpRouter.toWebHandler(
    routes.pipe(Layer.provide(HttpServer.layerServices)),
    { disableLogger: true }
  )
}
