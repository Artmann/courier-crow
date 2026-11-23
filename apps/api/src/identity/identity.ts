import type { EmailAddress } from '@mailbox/core'
import { Context, Effect, Layer } from 'effect'
import type { HttpServerRequest } from 'effect/http'

import { NotSignedIn } from '../http-errors'

export { NotSignedIn } from '../http-errors'

export type Caller =
  | { _tag: 'DeployClient' }
  | { _tag: 'Person'; email: EmailAddress }

interface IdentityShape {
  caller: (
    request: HttpServerRequest.HttpServerRequest
  ) => Effect.Effect<Caller, NotSignedIn>
}

export class Identity extends Context.Service<Identity, IdentityShape>()(
  'Identity'
) {}

// Always the same caller. For tests.
export const IdentityFixed = (caller: Caller): Layer.Layer<Identity> =>
  Layer.succeed(Identity, Identity.of({ caller: () => Effect.succeed(caller) }))
