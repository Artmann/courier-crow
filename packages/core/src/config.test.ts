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
      'The mail config has a problem at "people.sam.email": Expected a valid email address. Fix that entry and try again.'
    )
  })

  test('explains a missing entry', async () => {
    const message = await failureMessage({ app: { hostname: 'mail.acme.dev' } })

    expect(message).toEqual(
      'The mail config has a problem at "domains": Missing key. Fix that entry and try again.\n' +
        'The mail config has a problem at "people": Missing key. Fix that entry and try again.'
    )
  })

  test('explains input that is not an object', async () => {
    const message = await failureMessage('nope')

    expect(message).toEqual(
      'The mail config has a problem: Expected object. Fix that entry and try again.'
    )
  })
})
