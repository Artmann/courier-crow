import { HttpApi } from 'effect/http-api'

import { AdministrationApi } from './administration/administration-api'
import { ContactsApi } from './contacts/contacts-api'
import { ReadingApi } from './reading/reading-api'
import { SendingApi } from './sending/sending-api'
import { AppSeriesApi } from './series/app-series-api'
import { SeriesApi } from './series/series-api'
import { SnippetsApi } from './snippets/snippets-api'
import { AppLogApi } from './transactional/app-log-api'
import { TransactionalApi } from './transactional/transactional-api'

// One group per feature. Later features add their group here.
export class Api extends HttpApi.make('courier-crow')
  .add(AdministrationApi)
  .add(AppLogApi)
  .add(AppSeriesApi)
  .add(ContactsApi)
  .add(ReadingApi)
  .add(SendingApi)
  .add(SeriesApi)
  .add(SnippetsApi)
  .add(TransactionalApi) {}
