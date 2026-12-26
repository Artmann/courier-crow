import {
  desiredState,
  DomainName,
  EmailAddress,
  exampleConfig,
  planChanges,
  validateMailConfig
} from '@couriercrow/core'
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
    appsWithoutCredentials: [],
    currentPeople: [],
    cloudflare: [
      { _tag: 'EnableRouting', domain },
      { _tag: 'SetCatchAll', domain },
      { _tag: 'OnboardSending', domain },
      { _tag: 'UpdateAccessPolicy', add: [chris, sam], remove: [] }
    ],
    resources: [
      { _tag: 'Database', name: 'courier-crow', state: 'create' },
      { _tag: 'Bucket', name: 'courier-crow', state: 'use' },
      { _tag: 'AccessApplication', name: 'mail.acme.dev', state: 'create' },
      { _tag: 'Worker', name: 'courier-crow', state: 'replace' }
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
      '  + create database courier-crow',
      '  ~ use existing bucket courier-crow',
      '  + create Access application for mail.acme.dev',
      '  ~ replace existing Worker courier-crow',
      '  + deploy the Courier Crow app to mail.acme.dev',
      '',
      'acme.dev',
      '  + enable Email Routing',
      '  + route all mail to the Courier Crow app',
      '  + set up sending',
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

test('renders a change of app.authenticationHost in the App section', () => {
  const plan = (to: string | null): DeployPlan => ({
    app: 'deploy',
    appsWithoutCredentials: [],
    authenticationHost: { to },
    cloudflare: [],
    currentPeople: [],
    mail: [],
    resources: []
  })

  expect([renderPlan(plan('mx.example.net'), config), renderPlan(plan(null), config)]).toEqual([
    [
      'App',
      '  + deploy the Courier Crow app to mail.acme.dev',
      '  ~ read SPF, DKIM and DMARC from the Authentication-Results header of mx.example.net'
    ].join('\n'),
    [
      'App',
      '  + deploy the Courier Crow app to mail.acme.dev',
      '  ~ stop reading SPF, DKIM and DMARC: app.authenticationHost is not set, so every message shows Not checked'
    ].join('\n')
  ])
})

test('renders a removed mailbox as one archive line: its people keep reading it', () => {
  const desired = desiredState(config)
  const plan: DeployPlan = {
    app: 'unchanged',
    cloudflare: [],
    appsWithoutCredentials: [],
    currentPeople: desired.people,
    mail: planChanges(
      {
        ...desired,
        mailboxes: desired.mailboxes.filter(
          (mailbox) => mailbox.address === billing
        )
      },
      {
        apps: [],
        domains: desired.domains,
        mailboxes: desired.mailboxes.map((mailbox) => ({
          ...mailbox,
          state: 'active' as const
        })),
        people: desired.people,
        seriesProvider: null
      }
    ),
    resources: []
  }

  expect(renderPlan(plan, config)).toEqual(
    ['acme.dev', '  - archive mailbox hello@acme.dev (mail is kept)'].join('\n')
  )
})

test('renders removals, restores and renames', () => {
  const plan: DeployPlan = {
    app: 'unchanged',
    appsWithoutCredentials: [],
    currentPeople: [{ email: sam, name: 'Sam' }],
    resources: [],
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
      {
        app: 'unchanged',
        cloudflare: [],
        appsWithoutCredentials: [],
        currentPeople: [],
        mail: [],
        resources: []
      },
      config
    )
  ).toEqual('No changes. Everything matches mail.config.ts.')
})

test('renders a change to the Access application settings with the access changes', () => {
  expect(
    renderPlan(
      {
        app: 'unchanged',
        cloudflare: [
          { _tag: 'UpdateAccessPolicy', add: [sam], remove: [] },
          {
            _tag: 'UpdateAccessApplication',
            applicationId: 'application-0',
            sameSiteCookie: 'none'
          },
          {
            _tag: 'UpdateAccessApplication',
            applicationId: 'application-1',
            sameSiteCookie: null
          }
        ],
        appsWithoutCredentials: [],
        currentPeople: [],
        mail: [],
        resources: []
      },
      config
    )
  ).toEqual(
    [
      'Access to the app',
      '  + allow sam@example.com',
      '  ~ set the Access sign-in cookie to SameSite=Lax (now none)',
      '  ~ set the Access sign-in cookie to SameSite=Lax (now not set)'
    ].join('\n')
  )
})

test('says what --take-over replaces', () => {
  expect(
    renderPlan(
      {
        app: 'unchanged',
        cloudflare: [
          {
            _tag: 'ReplaceMxRecords',
            domain,
            records: [
              { host: 'aspmx.l.google.com', id: 'r1', priority: 1 },
              { host: 'alt1.aspmx.l.google.com', id: 'r2', priority: 5 }
            ]
          },
          {
            _tag: 'RemoveRoutingRules',
            domain,
            rules: [
              { description: 'sales@acme.dev → forward to x@y.z', id: 'a' },
              { description: 'all mail → drop', id: 'b' }
            ]
          },
          { _tag: 'EnableRouting', domain }
        ],
        appsWithoutCredentials: [],
        currentPeople: [],
        mail: [],
        resources: []
      },
      config
    )
  ).toEqual(
    [
      'acme.dev',
      '  - replace MX records pointing to aspmx.l.google.com, alt1.aspmx.l.google.com',
      '  - remove routing rule: sales@acme.dev → forward to x@y.z',
      '  - remove routing rule: all mail → drop',
      '  + enable Email Routing'
    ].join('\n')
  )
  expect(
    renderPlan(
      {
        app: 'unchanged',
        cloudflare: [
          {
            _tag: 'RemoveRoutingRules',
            domain,
            rules: [{ description: 'a@acme.dev → drop', id: 'a' }]
          }
        ],
        appsWithoutCredentials: [],
        currentPeople: [],
        mail: [],
        resources: []
      },
      config
    )
  ).toEqual('acme.dev\n  - remove routing rule: a@acme.dev → drop')
})

const hostile = '\x1b[2J‮'

test('prints no control characters from Cloudflare or the API', () => {
  const text = renderPlan(
    {
      app: 'unchanged',
      cloudflare: [
        {
          _tag: 'ReplaceMxRecords',
          domain,
          records: [{ host: `mx${hostile}.evil.net`, id: 'r', priority: 1 }]
        },
        {
          _tag: 'RemoveRoutingRules',
          domain,
          rules: [{ description: `rule${hostile}`, id: 'a' }]
        },
        { _tag: 'UpdateAccessPolicy', add: [], remove: [sam] }
      ],
      appsWithoutCredentials: [],
      currentPeople: [{ email: sam, name: `Sam${hostile}` }],
      mail: [{ _tag: 'RemovePerson', email: sam }],
      resources: []
    },
    config
  )

  expect(text.includes('\x1b')).toEqual(false)
  expect(text.includes(String.fromCharCode(0x202e))).toEqual(false)
  expect(text).toContain('Sam?[2J?')
  expect(text).toContain('mx?[2J?.evil.net')
  expect(text).toContain('- remove routing rule: rule?[2J?')
})

test('falls back to the email when the name of a removed person is unknown', () => {
  expect(
    renderPlan(
      {
        app: 'unchanged',
        cloudflare: [],
        appsWithoutCredentials: [],
        currentPeople: [],
        resources: [],
        mail: [{ _tag: 'RemovePerson', email: sam }]
      },
      config
    )
  ).toEqual('People\n  - remove sam@example.com')
})

test('renders apps in their own section, a new app as one line with its senders', () => {
  const noReply = email('no-reply@acme.dev')
  const receipts = email('receipts@acme.dev')
  const plan: DeployPlan = {
    app: 'unchanged',
    cloudflare: [],
    appsWithoutCredentials: [],
    currentPeople: [],
    mail: [
      { _tag: 'AddApp', domain, name: 'shop' },
      { _tag: 'SetAppSenders', name: 'blog', senders: [noReply] },
      { _tag: 'SetAppSenders', name: 'shop', senders: [noReply, receipts] },
      { _tag: 'SetAppViewers', name: 'blog', viewers: [sam] },
      { _tag: 'SetAppViewers', name: 'shop', viewers: [chris] },
      { _tag: 'RemoveApp', name: 'old' }
    ],
    resources: []
  }

  expect(renderPlan(plan, config)).toEqual(
    [
      'Apps',
      '  ~ change senders of blog',
      '  ~ change viewers of blog',
      '  - remove app old (its log is kept)',
      '  + add app shop (sends as no-reply@acme.dev, receipts@acme.dev)'
    ].join('\n')
  )
})

test('renders the series provider first, and the series of each app', () => {
  const hi = email('hello@acme.dev')
  const plan: DeployPlan = {
    app: 'unchanged',
    cloudflare: [],
    appsWithoutCredentials: [],
    currentPeople: [],
    mail: [
      { _tag: 'AddApp', domain, name: 'shop' },
      { _tag: 'SetSeriesProvider', provider: 'resend' },
      { _tag: 'SetAppSeries', name: 'blog', series: null },
      { _tag: 'SetAppSeries', name: 'news', series: { from: hi, postalAddress: 'Acme, 2 Main St' } },
      { _tag: 'SetAppSeries', name: 'shop', series: { from: hi, postalAddress: 'Acme, 1 Main St' } },
      { _tag: 'SetAppSenders', name: 'shop', senders: [hi] }
    ],
    resources: []
  }
  const removed: DeployPlan = {
    ...plan,
    mail: [{ _tag: 'SetSeriesProvider', provider: null }]
  }

  expect([renderPlan(plan, config), renderPlan(removed, config)]).toEqual([
    [
      'Apps',
      '  + send series through Resend',
      '  - stop series of blog (enrolments left stop sending)',
      '  ~ news sends series from hello@acme.dev, with "Acme, 2 Main St" in the footer',
      '  + add app shop (sends as hello@acme.dev)',
      '  + shop sends series from hello@acme.dev, with "Acme, 1 Main St" in the footer'
    ].join('\n'),
    ['Apps', '  - stop sending series (no provider is set up)'].join('\n')
  ])
})

test('an app that changes domain is moved, not added', () => {
  const other = Schema.decodeUnknownSync(DomainName)('other.dev')
  const plan: DeployPlan = {
    app: 'unchanged',
    appsWithoutCredentials: [],
    cloudflare: [],
    currentPeople: [],
    mail: [
      { _tag: 'AddApp', domain: other, name: 'shop' },
      {
        _tag: 'SetAppSenders',
        name: 'shop',
        senders: [email('no-reply@other.dev')]
      }
    ],
    movedApps: ['shop'],
    resources: []
  }

  expect(renderPlan(plan, config)).toEqual(
    ['Apps', '  ~ move shop to other.dev', '  ~ change senders of shop'].join('\n')
  )
})

test('notes an app whose domain has no sending yet, and an app that needs new credentials', async () => {
  const withApps = await Effect.runPromise(
    validateMailConfig({
      ...exampleConfig,
      apps: {
        blog: { domain: 'acme.dev', senders: ['news'], viewers: [] },
        shop: { domain: 'acme.dev', senders: ['no-reply'], viewers: [] }
      }
    })
  )
  const plan: DeployPlan = {
    app: 'unchanged',
    appsWithoutCredentials: ['blog'],
    cloudflare: [{ _tag: 'OnboardSending', domain }],
    currentPeople: [],
    mail: [
      { _tag: 'AddApp', domain, name: 'shop' },
      {
        _tag: 'SetAppSenders',
        name: 'shop',
        senders: [email('no-reply@acme.dev')]
      }
    ],
    resources: []
  }

  expect(renderPlan(plan, withApps)).toEqual(
    [
      'acme.dev',
      '  + set up sending',
      '',
      'Apps',
      '  ~ create new credentials for blog (the last deploy did not finish)',
      '  ! sending is not set up for acme.dev yet; blog cannot send until it is',
      '  + add app shop (sends as no-reply@acme.dev)',
      '  ! sending is not set up for acme.dev yet; shop cannot send until it is'
    ].join('\n')
  )
})

test('renders the changes for delivery problems', () => {
  const plan: DeployPlan = {
    app: 'unchanged',
    appsWithoutCredentials: [],
    cloudflare: [
      { _tag: 'ConnectDeliveryQueue' },
      { _tag: 'SubscribeDelivery', domain },
      { _tag: 'UnsubscribeDelivery', domain: 'old.dev', subscriptionId: 'subscription-1' }
    ],
    currentPeople: [],
    mail: [],
    resources: []
  }

  expect(renderPlan(plan, config)).toEqual(
    [
      'App',
      '  + read delivery problems from a queue',
      '',
      'acme.dev',
      '  + report delivery problems',
      '',
      'old.dev',
      '  - stop reporting delivery problems for old.dev'
    ].join('\n')
  )
})

test('renders the note about delivery problems last, also when nothing changes', () => {
  const plan: DeployPlan = {
    app: 'unchanged',
    appsWithoutCredentials: [],
    cloudflare: [],
    currentPeople: [],
    deliveryProblemsNote: 'Delivery problems could not be checked.',
    mail: [],
    resources: []
  }

  expect([
    renderPlan(plan, config),
    renderPlan({ ...plan, cloudflare: [{ _tag: 'OnboardSending', domain }] }, config)
  ]).toEqual([
    'No changes. Everything matches mail.config.ts.\n\n! Delivery problems could not be checked.',
    'acme.dev\n  + set up sending\n\n! Delivery problems could not be checked.'
  ])
})
