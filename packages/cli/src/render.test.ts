import {
  DomainName,
  EmailAddress,
  exampleConfig,
  validateMailConfig
} from '@mailbox/core'
import { Effect, Schema } from 'effect'
import { expect, test } from 'bun:test'

import type { DeployPlan } from './plan'
import { renderPlan } from './render'

const config = await Effect.runPromise(validateMailConfig(exampleConfig))
const domain = Schema.decodeUnknownSync(DomainName)('acme.dev')
const email = Schema.decodeUnknownSync(EmailAddress)
const chris = email('chris@example.com')
const sam = email('sam@example.com')
const billing = email('billing@acme.dev')
const hello = email('hello@acme.dev')

test('renders a first deploy', () => {
  const plan: DeployPlan = {
    app: 'deploy',
    currentPeople: [],
    cloudflare: [
      { _tag: 'EnableRouting', domain },
      { _tag: 'OnboardSending', domain },
      { _tag: 'SetCatchAll', domain },
      { _tag: 'UpdateAccessPolicy', add: [chris, sam], remove: [] }
    ],
    mail: [
      { _tag: 'AddDomain', domain },
      { _tag: 'AddPerson', email: chris, name: 'Chris' },
      { _tag: 'AddPerson', email: sam, name: 'Sam' },
      { _tag: 'AddMailbox', address: billing, domain },
      { _tag: 'AddMailbox', address: hello, domain },
      { _tag: 'GrantAccess', mailbox: billing, person: chris },
      { _tag: 'GrantAccess', mailbox: hello, person: chris },
      { _tag: 'GrantAccess', mailbox: hello, person: sam }
    ]
  }

  expect(renderPlan(plan, config)).toEqual(
    [
      'App',
      '  + deploy mailbox app to mail.acme.dev',
      '',
      'acme.dev',
      '  + enable Email Routing',
      '  + set up sending',
      '  + route all mail to the mailbox app',
      '  + add domain',
      '  + add mailbox billing@acme.dev',
      '  + add mailbox hello@acme.dev',
      '  + give chris@example.com access to billing@acme.dev',
      '  + give chris@example.com access to hello@acme.dev',
      '  + give sam@example.com access to hello@acme.dev',
      '',
      'People',
      '  + add Chris <chris@example.com>',
      '  + add Sam <sam@example.com>',
      '',
      'Access to the app',
      '  + allow chris@example.com',
      '  + allow sam@example.com'
    ].join('\n')
  )
})

test('renders removals, restores and renames', () => {
  const plan: DeployPlan = {
    app: 'unchanged',
    currentPeople: [{ email: sam, name: 'Sam' }],
    cloudflare: [
      { _tag: 'RemoveCatchAll', domain },
      { _tag: 'UpdateAccessPolicy', add: [], remove: [sam] }
    ],
    mail: [
      { _tag: 'RenamePerson', email: chris, name: 'Christoffer' },
      { _tag: 'RestoreMailbox', address: billing },
      { _tag: 'RevokeAccess', mailbox: hello, person: sam },
      { _tag: 'ArchiveMailbox', address: hello },
      { _tag: 'RemovePerson', email: sam },
      { _tag: 'RemoveDomain', domain }
    ]
  }

  expect(renderPlan(plan, config)).toEqual(
    [
      'acme.dev',
      '  - stop receiving mail for acme.dev',
      '  ~ restore mailbox billing@acme.dev',
      "  - remove sam@example.com's access to hello@acme.dev",
      '  - archive mailbox hello@acme.dev (mail is kept)',
      '  - remove domain',
      '',
      'People',
      '  ~ rename chris@example.com to Christoffer',
      '  - remove Sam <sam@example.com>',
      '',
      'Access to the app',
      '  - stop allowing sam@example.com'
    ].join('\n')
  )
})

test('renders an empty plan', () => {
  expect(
    renderPlan(
      { app: 'unchanged', cloudflare: [], currentPeople: [], mail: [] },
      config
    )
  ).toEqual('No changes. Everything matches mail.config.ts.')
})

test('falls back to the email when the name of a removed person is unknown', () => {
  expect(
    renderPlan(
      {
        app: 'unchanged',
        cloudflare: [],
        currentPeople: [],
        mail: [{ _tag: 'RemovePerson', email: sam }]
      },
      config
    )
  ).toEqual('People\n  - remove sam@example.com')
})
