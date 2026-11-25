import { Effect } from 'effect'
import { describe, expect, test } from 'bun:test'

import { defineMail, validateMailConfig, type MailConfigInput } from './config'
import { exampleConfig } from './example-config'

async function failureMessage(input: unknown): Promise<string> {
  const error = await Effect.runPromise(Effect.flip(validateMailConfig(input)))

  return error.message
}

describe('defineMail', () => {
  test('returns the config it is given', () => {
    const config: MailConfigInput = {
      app: { hostname: 'mail.acme.dev' },
      domains: {},
      people: {}
    }

    expect(defineMail(config)).toEqual(config)
  })
})

describe('app.authenticationHost', () => {
  const withHost = (authenticationHost: unknown) => ({
    ...exampleConfig,
    app: { authenticationHost, hostname: 'mail.acme.dev' }
  })

  test('takes a host name', async () => {
    const config = await Effect.runPromise(validateMailConfig(withHost('mx.example.net')))

    expect<unknown>(config.app).toEqual({
      authenticationHost: 'mx.example.net',
      hostname: 'mail.acme.dev'
    })
  })

  test('refuses anything that is not a host name', async () => {
    expect(
      await Promise.all([
        failureMessage(withHost('MX.Example.net')),
        failureMessage(withHost('not a host')),
        failureMessage(withHost(42))
      ])
    ).toEqual([
      "app.authenticationHost must be a host name in lower case, for example 'mx.example.net'.",
      "app.authenticationHost must be a host name in lower case, for example 'mx.example.net'.",
      "app.authenticationHost must be a host name in lower case, for example 'mx.example.net'."
    ])
  })
})

describe('app.branding', () => {
  const branded = (branding: unknown) => ({
    ...exampleConfig,
    app: { branding, hostname: 'mail.acme.dev' }
  })

  test('accepts a name and an accent colour that reads on both themes', async () => {
    const config = await Effect.runPromise(
      validateMailConfig(branded({ accentColor: '#2563eb', name: 'Acme Mail' }))
    )

    expect<unknown>(config.app).toEqual({
      branding: { accentColor: '#2563eb', name: 'Acme Mail' },
      hostname: 'mail.acme.dev'
    })
  })

  test('refuses a colour that is hard to read, saying on which theme', async () => {
    expect(
      await Promise.all([
        failureMessage(branded({ accentColor: '#fff' })),
        failureMessage(branded({ accentColor: '#1e1b4b' })),
        failureMessage(branded({ accentColor: 'blue' }))
      ])
    ).toEqual([
      'app.branding.accentColor "#fff" is hard to read on a light background. Pick a darker colour.',
      'app.branding.accentColor "#1e1b4b" is hard to read on a dark background. Pick a lighter colour.',
      'app.branding.accentColor "blue" is not a hex colour. Write it like "#2563eb".'
    ])
  })

  test('refuses a name that is empty, too long or on two lines', async () => {
    expect(
      await Promise.all([
        failureMessage(branded({ name: '  ' })),
        failureMessage(branded({ name: 'x'.repeat(41) })),
        failureMessage(branded({ name: 'Acme\nMail' }))
      ])
    ).toEqual([
      'app.branding.name is empty. Give the app a name, or leave it out to use Courier Crow.',
      'app.branding.name is longer than 40 characters. Shorten it.',
      'app.branding.name must fit on one line.'
    ])
  })

  test('takes no other setting', async () => {
    expect(await failureMessage(branded({ logo: 'x.png' }))).toEqual(
      expect.stringContaining('app.branding')
    )
  })
})

describe('validateMailConfig', () => {
  test('accepts the example config', async () => {
    const config = await Effect.runPromise(validateMailConfig(exampleConfig))

    expect<unknown>(config).toEqual(exampleConfig)
  })

  test('lower-cases person emails', async () => {
    const config = await Effect.runPromise(
      validateMailConfig({
        ...exampleConfig,
        people: {
          ...exampleConfig.people,
          chris: { email: 'Chris@Example.com', name: 'Chris' }
        }
      })
    )

    expect<unknown>(config.people.chris).toEqual({
      email: 'chris@example.com',
      name: 'Chris'
    })
  })

  test('rejects a mailbox that lists an unknown person', async () => {
    const message = await failureMessage({
      ...exampleConfig,
      people: { chris: exampleConfig.people.chris }
    })

    expect(message).toEqual(
      'Mailbox hello@acme.dev lists "sam", but there is no person named "sam" under people. Add them or remove the name.'
    )
  })

  test.each(['constructor', 'toString'])(
    'rejects a mailbox that lists the inherited property %p',
    async (name) => {
      const message = await failureMessage({
        ...exampleConfig,
        domains: {
          'acme.dev': { mailboxes: { hello: { people: [name] } } }
        }
      })

      expect(message).toEqual(
        `Mailbox hello@acme.dev lists "${name}", but there is no person named "${name}" under people. Add them or remove the name.`
      )
    }
  )

  test('needs at least one person, but no domain or mailbox, and allows a mailbox without people', async () => {
    expect(
      await failureMessage({
        app: { hostname: 'mail.acme.dev' },
        domains: {},
        people: {}
      })
    ).toEqual(
      'mail.config.ts needs at least one person under people. Add yourself.'
    )

    const nothingElse = {
      app: { hostname: 'mail.acme.dev' },
      domains: {},
      people: exampleConfig.people
    }
    const emptyMailbox = {
      ...exampleConfig,
      domains: { 'acme.dev': { mailboxes: { hello: { people: [] } } } }
    }

    expect<unknown>(await Effect.runPromise(validateMailConfig(nothingElse))).toEqual(
      nothingElse
    )
    expect<unknown>(await Effect.runPromise(validateMailConfig(emptyMailbox))).toEqual(
      emptyMailbox
    )
  })

  test('rejects a person listed twice in one mailbox', async () => {
    const message = await failureMessage({
      ...exampleConfig,
      domains: {
        'acme.dev': { mailboxes: { hello: { people: ['chris', 'chris'] } } }
      }
    })

    expect(message).toEqual(
      'Mailbox hello@acme.dev lists "chris" twice. Remove the duplicate.'
    )
  })

  test('rejects two people with the same email', async () => {
    const message = await failureMessage({
      ...exampleConfig,
      people: {
        ...exampleConfig.people,
        christoffer: { email: 'Chris@example.com', name: 'Christoffer' }
      }
    })

    expect(message).toEqual(
      'People "chris" and "christoffer" both use chris@example.com. Give each person their own email.'
    )
  })

  test.each(['Hello', 'he llo', 'a+b'])(
    'rejects the invalid mailbox name %p',
    async (name) => {
      const message = await failureMessage({
        ...exampleConfig,
        domains: {
          'acme.dev': { mailboxes: { [name]: { people: ['chris'] } } }
        }
      })

      expect(message).toEqual(
        `Mailbox name "${name}" on acme.dev is not valid. Use lower-case letters, digits, dots, dashes or underscores.`
      )
    }
  )

  test('explains which entry has the wrong shape', async () => {
    const message = await failureMessage({
      ...exampleConfig,
      people: {
        ...exampleConfig.people,
        sam: { email: 'not-an-email', name: 'Sam' }
      }
    })

    expect(message).toEqual(
      "people.sam.email must be an email address, for example 'chris@example.com'."
    )
  })

  test('explains missing domains and people', async () => {
    const message = await failureMessage({ app: { hostname: 'mail.acme.dev' } })

    expect(message).toEqual(
      "domains is missing. Add your domains, for example domains: { 'acme.dev': { mailboxes: { hello: { people: ['chris'] } } } }, or domains: {} for none.\n" +
        "people is missing. Add yourself, for example people: { chris: { email: 'chris@example.com', name: 'Chris' } }."
    )
  })

  test('explains a missing app', async () => {
    const { app: _app, ...withoutApp } = exampleConfig

    expect(await failureMessage(withoutApp)).toEqual(
      "app is missing. Say where the web app lives, for example app: { hostname: 'mail.acme.dev' }."
    )
  })

  test('explains a host name that is not valid', async () => {
    expect(
      await failureMessage({ ...exampleConfig, app: { hostname: 'Mail Acme' } })
    ).toEqual(
      "app.hostname must be a host name in lower case, for example 'mail.acme.dev'."
    )
  })

  test('says when a domain name is too long', async () => {
    const longLabel = 'a'.repeat(64)
    const longName = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(58)}.dev`

    expect([
      await failureMessage({ ...exampleConfig, app: { hostname: `${longLabel}.acme.dev` } }),
      await failureMessage({
        ...exampleConfig,
        domains: {
          ...exampleConfig.domains,
          [longName]: { mailboxes: { hello: { people: ['chris'] } } }
        }
      })
    ]).toEqual([
      'app.hostname is too long for a domain name. Each part between dots can have at most 63 characters, and the whole name at most 253.',
      `domains."${longName}" is too long for a domain name. Each part between dots can have at most 63 characters, and the whole name at most 253.`
    ])
  })

  test('refuses a domain key that is not a domain name instead of skipping it', async () => {
    const message = await failureMessage({
      ...exampleConfig,
      domains: {
        ...exampleConfig.domains,
        'Acme..io': { mailboxes: { hello: { people: ['chris'] } } }
      }
    })

    expect(message).toEqual(
      `domains."Acme..io" is not a domain name. Write the domain in lower case, for example 'acme.dev'.`
    )
  })

  test('names a mailbox without people and a person without a name, with quoted domains', async () => {
    const message = await failureMessage({
      ...exampleConfig,
      domains: { 'acme.dev': { mailboxes: { hello: {} } } },
      people: { chris: { email: 'chris@example.com' } }
    })

    expect(message).toEqual(
      "domains.\"acme.dev\".mailboxes.hello needs a people list, for example { people: ['chris'] }.\n" +
        'people.chris needs an email and a name.'
    )
  })

  test('names a setting it does not know', async () => {
    expect(
      await failureMessage({
        ...exampleConfig,
        app: { hostname: 'mail.acme.dev', hostnmae: 'x' }
      })
    ).toEqual(
      'app.hostnmae is not a setting of mail.config.ts. Remove it or check the spelling.'
    )
  })

  test('accepts apps with senders and viewers', async () => {
    const withApps = {
      ...exampleConfig,
      apps: {
        shop: {
          domain: 'acme.dev',
          senders: ['no-reply', 'receipts'],
          viewers: ['chris']
        },
        'status-page': { domain: 'acme.dev', senders: ['alerts'], viewers: [] }
      }
    }

    expect<unknown>(await Effect.runPromise(validateMailConfig(withApps))).toEqual(
      withApps
    )
  })

  test.each([
    [
      'an unknown domain',
      { shop: { domain: 'acme.io', senders: ['no-reply'], viewers: [] } },
      'App shop uses the domain acme.io, which is not under domains. Add the domain or fix the name.'
    ],
    [
      'no senders',
      { shop: { domain: 'acme.dev', senders: [], viewers: [] } },
      "App shop needs at least one sender, for example senders: ['no-reply']."
    ],
    [
      'a sender name that is not valid',
      { shop: { domain: 'acme.dev', senders: ['No Reply'], viewers: [] } },
      'Sender "No Reply" of app shop is not valid. Use lower-case letters, digits, dots, dashes or underscores.'
    ],
    [
      'an unknown viewer',
      { shop: { domain: 'acme.dev', senders: ['no-reply'], viewers: ['kim'] } },
      'App shop lists "kim" as a viewer, but there is no person named "kim" under people. Add them or remove the name.'
    ],
    [
      'an app name that is not valid',
      { 'Shop!': { domain: 'acme.dev', senders: ['no-reply'], viewers: [] } },
      'App name "Shop!" is not valid. Use lower-case letters, digits and dashes.'
    ],
    [
      'an app without senders or viewers lists',
      { shop: { domain: 'acme.dev' } },
      "apps.shop needs a domain, senders and viewers, for example { domain: 'acme.dev', senders: ['no-reply'], viewers: ['chris'] }."
    ]
  ])('rejects an app with %s', async (_situation, apps, expected) => {
    expect(await failureMessage({ ...exampleConfig, apps })).toEqual(expected)
  })

  test.each([
    ['.hello', 'Mailbox name ".hello" on acme.dev is not valid. Start and end it with a letter or digit, and do not put two dots in a row.'],
    ['hello-', 'Mailbox name "hello-" on acme.dev is not valid. Start and end it with a letter or digit, and do not put two dots in a row.'],
    ['he..llo', 'Mailbox name "he..llo" on acme.dev is not valid. Start and end it with a letter or digit, and do not put two dots in a row.']
  ])('rejects the mailbox name %p that does not start and end well', async (name, expected) => {
    expect(
      await failureMessage({
        ...exampleConfig,
        domains: { 'acme.dev': { mailboxes: { [name]: { people: ['chris'] } } } }
      })
    ).toEqual(expected)
  })

  test.each([
    [
      'a sender that ends with a dot',
      { shop: { domain: 'acme.dev', senders: ['no-reply.'], viewers: [] } },
      'Sender "no-reply." of app shop is not valid. Start and end it with a letter or digit, and do not put two dots in a row.'
    ],
    [
      'a sender with two dots in a row',
      { shop: { domain: 'acme.dev', senders: ['no..reply'], viewers: [] } },
      'Sender "no..reply" of app shop is not valid. Start and end it with a letter or digit, and do not put two dots in a row.'
    ],
    [
      'an app name longer than 100 characters',
      { ['a'.repeat(101)]: { domain: 'acme.dev', senders: ['no-reply'], viewers: [] } },
      `App name "${'a'.repeat(101)}" is longer than 100 characters. Shorten it.`
    ],
    [
      'a viewer named after an inherited property',
      { shop: { domain: 'acme.dev', senders: ['no-reply'], viewers: ['constructor'] } },
      'App shop lists "constructor" as a viewer, but there is no person named "constructor" under people. Add them or remove the name.'
    ],
    [
      'an app name that starts with a dash',
      { '-shop': { domain: 'acme.dev', senders: ['no-reply'], viewers: [] } },
      'App name "-shop" is not valid. Start and end it with a letter or digit.'
    ]
  ])('rejects %s', async (_situation, apps, expected) => {
    expect(await failureMessage({ ...exampleConfig, apps })).toEqual(expected)
  })

  describe('series', () => {
    const shop = (series: unknown) => ({
      shop: { domain: 'acme.dev', senders: ['no-reply', 'hello'], series, viewers: [] }
    })
    const providerMessage =
      "Series need a mail provider that allows them. Add series: { provider: 'resend' } to mail.config.ts, deploy, and run bunx couriercrow set-secret RESEND_API_KEY."
    const postalMessage =
      'Series for shop need a postalAddress. It is shown in the footer of every mail.'

    test('accepts an app with series and the provider', async () => {
      const withSeries = {
        ...exampleConfig,
        apps: shop({ from: 'hello', postalAddress: 'Acme, 1 Main St, Dublin' }),
        series: { provider: 'resend' }
      }

      expect<unknown>(await Effect.runPromise(validateMailConfig(withSeries))).toEqual(
        withSeries
      )
    })

    test('accepts the provider without any app that uses it', async () => {
      const withProvider = { ...exampleConfig, series: { provider: 'resend' } }

      expect<unknown>(await Effect.runPromise(validateMailConfig(withProvider))).toEqual(
        withProvider
      )
    })

    test.each([
      [
        'series but no provider',
        { apps: shop({ from: 'hello', postalAddress: 'Acme, Dublin' }) },
        providerMessage
      ],
      [
        'an empty postal address',
        {
          apps: shop({ from: 'hello', postalAddress: '  ' }),
          series: { provider: 'resend' }
        },
        postalMessage
      ],
      [
        'no postal address',
        { apps: shop({ from: 'hello' }), series: { provider: 'resend' } },
        postalMessage
      ],
      [
        'a postal address on two lines',
        {
          apps: shop({ from: 'hello', postalAddress: 'Acme\n1 Main St' }),
          series: { provider: 'resend' }
        },
        'The postalAddress of shop must fit on one line. Separate its parts with commas.'
      ],
      [
        'a postal address longer than 300 characters',
        {
          apps: shop({ from: 'hello', postalAddress: 'a'.repeat(301) }),
          series: { provider: 'resend' }
        },
        'The postalAddress of shop is longer than 300 characters. Shorten it.'
      ],
      [
        'a from that is not a sender',
        {
          apps: shop({ from: 'news', postalAddress: 'Acme, Dublin' }),
          series: { provider: 'resend' }
        },
        'Series for shop send from "news", which is not one of its senders. Add "news" to senders or use one of them.'
      ],
      [
        'no from',
        {
          apps: shop({ postalAddress: 'Acme, Dublin' }),
          series: { provider: 'resend' }
        },
        "apps.shop.series needs a from and a postalAddress, for example { from: 'hello', postalAddress: 'Acme, 1 Main St, Dublin' }."
      ],
      [
        'an unknown provider',
        { series: { provider: 'mailgun' } },
        "series.provider must be 'resend', the only provider Courier Crow supports for now."
      ]
    ])('rejects %s', async (_situation, extra, expected) => {
      expect(await failureMessage({ ...exampleConfig, ...extra })).toEqual(expected)
    })
  })

  test.each([
    ['', 'Person "chris" needs a name, for example name: \'Chris\'.'],
    ['   ', 'Person "chris" needs a name, for example name: \'Chris\'.'],
    ['Chris\nEvil', 'The name of person "chris" must fit on one line.'],
    ['C'.repeat(101), 'The name of person "chris" is longer than 100 characters. Shorten it.']
  ])('rejects the person name %p', async (name, expected) => {
    expect(
      await failureMessage({
        ...exampleConfig,
        people: { ...exampleConfig.people, chris: { email: 'chris@example.com', name } }
      })
    ).toEqual(expected)
  })

  test.each(['__proto__', 'constructor', 'prototype'])(
    'refuses %p as a key anywhere',
    async (key) => {
      const message = `"${key}" cannot be used as a name in mail.config.ts. Choose another name.`
      const withPerson = JSON.parse(
        JSON.stringify({ ...exampleConfig, people: { ...exampleConfig.people } }).replace(
          '"sam":',
          `"${key}":`
        )
      ) as unknown
      const withMailbox = JSON.parse(
        JSON.stringify(exampleConfig).replace('"billing":', `"${key}":`)
      ) as unknown
      const withApp = JSON.parse(
        JSON.stringify({
          ...exampleConfig,
          apps: { shop: { domain: 'acme.dev', senders: ['no-reply'], viewers: [] } }
        }).replace('"shop":', `"${key}":`)
      ) as unknown

      expect([
        await failureMessage(withPerson),
        await failureMessage(withMailbox),
        await failureMessage(withApp)
      ]).toEqual([message, message, message])
    }
  )

  test('refuses names and keys that are too long, and addresses longer than 254 characters', async () => {
    const long = (length: number) => 'a'.repeat(length)
    const longDomain = `${'d'.repeat(60)}.${'d'.repeat(60)}.${'d'.repeat(60)}.${'d'.repeat(60)}.dev`
    const app = { domain: 'acme.dev', senders: ['no-reply'], viewers: [] }

    expect([
      await failureMessage({
        ...exampleConfig,
        domains: { 'acme.dev': { mailboxes: { [long(65)]: { people: ['chris'] } } } }
      }),
      await failureMessage({ ...exampleConfig, apps: { shop: { ...app, senders: [long(65)] } } }),
      await failureMessage({
        ...exampleConfig,
        people: { ...exampleConfig.people, [long(101)]: { email: 'kim@example.com', name: 'Kim' } }
      }),
      await failureMessage({
        ...exampleConfig,
        domains: { [longDomain]: { mailboxes: { [long(40)]: { people: ['chris'] } } } }
      }),
      await failureMessage({
        ...exampleConfig,
        apps: { shop: { ...app, domain: longDomain, senders: [long(40)] } },
        domains: { ...exampleConfig.domains, [longDomain]: { mailboxes: {} } }
      })
    ]).toEqual([
      `Mailbox name "${long(65)}" on acme.dev is longer than 64 characters. Shorten it.`,
      `Sender "${long(65)}" of app shop is longer than 64 characters. Shorten it.`,
      `The name "${long(101)}" under people is longer than 100 characters. Shorten it.`,
      `The address ${long(40)}@${longDomain} is longer than 254 characters. Use a shorter name or domain.`,
      `The address ${long(40)}@${longDomain} is longer than 254 characters. Use a shorter name or domain.`
    ])
    // At the limits it is taken.
    expect(
      (
        await Effect.runPromise(
          Effect.result(
            validateMailConfig({
              ...exampleConfig,
              domains: { 'acme.dev': { mailboxes: { [long(64)]: { people: ['chris'] } } } }
            })
          )
        )
      )._tag
    ).toEqual('Success')
  })

  test('refuses a literal __proto__ key in every record, which would otherwise vanish', async () => {
    const message = '"__proto__" cannot be used as a name in mail.config.ts. Choose another name.'
    const app = { domain: 'acme.dev', senders: ['no-reply'], viewers: [] }

    expect([
      await failureMessage({
        ...exampleConfig,
        people: { __proto__: { email: 'kim@example.com', name: 'Kim' }, ...exampleConfig.people }
      }),
      await failureMessage({
        ...exampleConfig,
        domains: { __proto__: { mailboxes: {} }, ...exampleConfig.domains }
      }),
      await failureMessage({
        ...exampleConfig,
        domains: {
          'acme.dev': { mailboxes: { __proto__: { people: ['chris'] }, hello: { people: ['chris'] } } }
        }
      }),
      await failureMessage({ ...exampleConfig, apps: { __proto__: app, shop: app } }),
      await failureMessage({
        ...exampleConfig,
        apps: {
          shop: { ...app, series: { __proto__: { from: 'no-reply' }, postalAddress: 'Acme' } }
        },
        series: { provider: 'resend' }
      }),
      await failureMessage({ ...exampleConfig, series: { __proto__: { provider: 'resend' } } })
    ]).toEqual([message, message, message, message, message, message])
  })

  test('takes records made without a prototype', async () => {
    const people = Object.assign(Object.create(null) as object, exampleConfig.people)

    expect<unknown>(
      (await Effect.runPromise(validateMailConfig({ ...exampleConfig, people }))).people
    ).toEqual(exampleConfig.people)
  })

  test('refuses an app hostname that is a mail domain', async () => {
    expect(
      await failureMessage({ ...exampleConfig, app: { hostname: 'acme.dev' } })
    ).toEqual(
      'app.hostname cannot be the same as a mail domain (acme.dev). Use a subdomain such as mail.acme.dev.'
    )
  })

  test('explains input that is not an object', async () => {
    const message = await failureMessage('nope')

    expect(message).toEqual(
      'mail.config.ts must export an object with app, domains and people.'
    )
  })
})
