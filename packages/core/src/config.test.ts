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

  test('explains input that is not an object', async () => {
    const message = await failureMessage('nope')

    expect(message).toEqual(
      'mail.config.ts must export an object with app, domains and people.'
    )
  })
})
