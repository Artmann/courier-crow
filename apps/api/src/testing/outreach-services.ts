import { Layer } from 'effect'

import { ContactQueries } from '../database/contact-queries'
import { SnippetQueries } from '../database/snippet-queries'

// What the snippet and contact handlers need. For the tests of the other
// groups, which build every handler.
export const OutreachServices = Layer.merge(ContactQueries.layer, SnippetQueries.layer)
