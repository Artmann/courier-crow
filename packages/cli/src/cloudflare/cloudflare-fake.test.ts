import { EmailAddress } from '@couriercrow/core'
import { Effect, Schema } from 'effect'
import { expect, test } from 'bun:test'

import { Cloudflare } from './cloudflare-client'
import { CloudflareFake } from './cloudflare-client.fake'
import type { CloudflareFakeInspect } from './cloudflare-client.fake'

const chris = Schema.decodeUnknownSync(EmailAddress)('chris@example.com')

// The fake must catch an update that sends policies, like Cloudflare, which
// would take them as the new list.
test('an application update that sends its policies as objects drops them', async () => {
  const inspect: Partial<CloudflareFakeInspect> = {}
  const layer = CloudflareFake(
    {
      accessApplications: { 'mail.acme.dev': { audience: 'audience', id: 'application-0' } },
      accessPolicyEmails: [chris],
      applicationUpdateBody: (record) => ({ ...record, same_site_cookie_attribute: 'lax' }),
      deployPolicyTokenId: 'token-deploy'
    },
    [],
    inspect
  )

  await Effect.runPromise(
    Cloudflare.use((cloudflare) => cloudflare.updateAccessApplication('application-0')).pipe(
      Effect.provide(layer)
    )
  )

  expect(inspect.policies).toEqual([])
})

test('the real update body keeps the policies attached', async () => {
  const inspect: Partial<CloudflareFakeInspect> = {}
  const layer = CloudflareFake(
    {
      accessApplications: { 'mail.acme.dev': { audience: 'audience', id: 'application-0' } },
      accessPolicyEmails: [chris],
      deployPolicyTokenId: 'token-deploy'
    },
    [],
    inspect
  )

  await Effect.runPromise(
    Cloudflare.use((cloudflare) => cloudflare.updateAccessApplication('application-0')).pipe(
      Effect.provide(layer)
    )
  )

  expect(inspect.policies?.map((policy) => policy.name)).toEqual([
    'Courier Crow people',
    'Courier Crow deploy'
  ])
})
