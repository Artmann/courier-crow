import { Effect } from 'effect'
import { HttpServerRequest } from 'effect/http'

import { Forbidden } from '../http-errors'
import { Identity, unknownClientMessage } from './identity'

export const sendingAppOnlyMessage =
  'Only apps declared in mail.config.ts can send through this endpoint.'

// Fails with NotSignedIn when the request has no valid sign-in, and with
// Forbidden for people and the deploy command. Gives the app's name.
export const requireSendingApp = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest
  const caller = yield* (yield* Identity).caller(request)

  if (caller._tag === 'UnknownClient') {
    return yield* Effect.fail(new Forbidden({ message: unknownClientMessage }))
  }

  if (caller._tag !== 'SendingApp') {
    return yield* Effect.fail(new Forbidden({ message: sendingAppOnlyMessage }))
  }

  return { name: caller.name }
})
