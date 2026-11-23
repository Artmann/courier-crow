import { Effect } from 'effect'
import { expect, test } from 'bun:test'

import { validateMailConfig } from './config'
import { desiredState } from './desired-state'
import { exampleConfig } from './example-config'

test('desiredState flattens and sorts the example config', async () => {
  const config = await Effect.runPromise(validateMailConfig(exampleConfig))

  expect<unknown>(desiredState(config)).toEqual({
    domains: ['acme.dev'],
    mailboxes: [
      {
        address: 'billing@acme.dev',
        domain: 'acme.dev',
        people: ['chris@example.com']
      },
      {
        address: 'hello@acme.dev',
        domain: 'acme.dev',
        people: ['chris@example.com', 'sam@example.com']
      }
    ],
    people: [
      { email: 'chris@example.com', name: 'Chris' },
      { email: 'sam@example.com', name: 'Sam' }
    ]
  })
})

test('desiredState sorts domains, mailboxes and people from unordered input', async () => {
  const config = await Effect.runPromise(
    validateMailConfig({
      app: { hostname: 'mail.zed.dev' },
      domains: {
        'zed.dev': { mailboxes: { zed: { people: ['sam', 'chris'] } } },
        'acme.dev': { mailboxes: { hello: { people: ['sam'] } } }
      },
      people: {
        sam: { email: 'sam@example.com', name: 'Sam' },
        chris: { email: 'chris@example.com', name: 'Chris' }
      }
    })
  )

  expect<unknown>(desiredState(config)).toEqual({
    domains: ['acme.dev', 'zed.dev'],
    mailboxes: [
      {
        address: 'hello@acme.dev',
        domain: 'acme.dev',
        people: ['sam@example.com']
      },
      {
        address: 'zed@zed.dev',
        domain: 'zed.dev',
        people: ['chris@example.com', 'sam@example.com']
      }
    ],
    people: [
      { email: 'chris@example.com', name: 'Chris' },
      { email: 'sam@example.com', name: 'Sam' }
    ]
  })
})
