import { Effect, Layer } from 'effect'

import { Identity } from '../identity/identity'
import type { Caller } from '../identity/identity'

// Always the same caller. Lives here so production code cannot wire it by
// accident.
export const IdentityFixed = (caller: Caller): Layer.Layer<Identity> =>
  Layer.succeed(Identity, Identity.of({ caller: () => Effect.succeed(caller) }))
