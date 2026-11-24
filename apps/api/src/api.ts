import { HttpApi } from 'effect/http-api'

import { AdministrationApi } from './administration/administration-api'
import { ReadingApi } from './reading/reading-api'
import { SendingApi } from './sending/sending-api'
import { TransactionalApi } from './transactional/transactional-api'

// One group per feature. Later features add their group here.
export class Api extends HttpApi.make('mailbox')
  .add(AdministrationApi)
  .add(ReadingApi)
  .add(SendingApi)
  .add(TransactionalApi) {}
