import { HttpApi } from 'effect/http-api'

import { ReadingApi } from './reading/reading-api'
import { SendingApi } from './sending/sending-api'

// One group per feature. Later features add their group here.
export class Api extends HttpApi.make('mailbox')
  .add(ReadingApi)
  .add(SendingApi) {}
