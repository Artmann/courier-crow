import { Layer } from 'effect'

import { SeriesQueries } from '../database/series-queries'
import { SeriesSenderMissing } from '../series/series-sender'

// What the series handlers need, without a provider key. For the tests of the
// other groups, which build every handler.
export const SeriesServicesWithoutKey = Layer.merge(SeriesQueries.layer, SeriesSenderMissing)
