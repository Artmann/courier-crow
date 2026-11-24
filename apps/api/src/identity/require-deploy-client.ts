import { Effect } from 'effect'
import { HttpServerRequest } from 'effect/http'

import { Forbidden } from '../http-errors'
import { Identity, unknownClientMessage } from './identity'

export const deployClientOnlyMessage =
  'Only the deploy command can call this endpoint.'

// Fails with NotSignedIn when the request has no valid sign-in, and with
// Forbidden for everyone but the deploy command.
export const requireDeployClient = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest
  const caller = yield* (yield* Identity).caller(request)

  if (caller._tag === 'UnknownClient') {
    return yield* Effect.fail(new Forbidden({ message: unknownClientMessage }))
  }

  if (caller._tag !== 'DeployClient') {
    return yield* Effect.fail(new Forbidden({ message: deployClientOnlyMessage }))
  }
})
