import type { EmailAddress } from '@mailbox/core'
import { Context } from 'effect'
import type { Effect } from 'effect'
import type { HttpServerRequest } from 'effect/http'

import { NotSignedIn } from '../http-errors'

export { NotSignedIn } from '../http-errors'

// SendingApp: an app declared in mail.config.ts, calling with its own Access
// service token. It may only send and read its own messages.
export type Caller =
  | { _tag: 'DeployClient' }
  | { _tag: 'Person'; email: EmailAddress }
  | { _tag: 'SendingApp'; name: string }

interface IdentityShape {
  caller: (
    request: HttpServerRequest.HttpServerRequest
  ) => Effect.Effect<Caller, NotSignedIn>
}

export class Identity extends Context.Service<Identity, IdentityShape>()(
  'Identity'
) {}
