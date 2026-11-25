import { validateMailConfig } from '@couriercrow/core'
import { Effect } from 'effect'
import { expect, test } from 'bun:test'

import { defineMail } from './index'
import type { MailConfig, MailConfigInput } from './index'

// mail.config.ts imports defineMail from couriercrow, so a config repository
// needs one package.
test('re-exports defineMail and the config types', async () => {
  const input: MailConfigInput = defineMail({
    app: { hostname: 'mail.acme.dev' },
    domains: { 'acme.dev': { mailboxes: { hello: { people: ['chris'] } } } },
    people: { chris: { email: 'chris@example.com', name: 'Chris' } }
  })
  const config: MailConfig = await Effect.runPromise(validateMailConfig(input))

  expect<unknown>(config.app).toEqual({ hostname: 'mail.acme.dev' })
})
