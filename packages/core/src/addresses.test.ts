import { Effect, Schema } from 'effect'
import { describe, expect, test } from 'bun:test'

import {
  DomainName,
  EmailAddress,
  mailboxAddress,
  normalizeRecipient
} from './addresses'

describe('DomainName', () => {
  test('accepts a plain domain', () => {
    expect<string>(Schema.decodeUnknownSync(DomainName)('acme.dev')).toEqual(
      'acme.dev'
    )
  })

  test('rejects a value that is not a domain', () => {
    expect(() => Schema.decodeUnknownSync(DomainName)('not a domain')).toThrow()
    expect(() => Schema.decodeUnknownSync(DomainName)('localhost')).toThrow()
  })
})

describe('EmailAddress', () => {
  test('lower-cases on decode', () => {
    expect<string>(
      Schema.decodeUnknownSync(EmailAddress)('Chris@Example.COM')
    ).toEqual('chris@example.com')
  })

  test('rejects a value that is not an email address', async () => {
    const result = await Effect.runPromise(
      Effect.flip(Schema.decodeUnknownEffect(EmailAddress)('chris'))
    )

    expect(result._tag).toEqual('SchemaError')
  })
})

describe('mailboxAddress', () => {
  test('joins the local part and the domain', () => {
    const domain = Schema.decodeUnknownSync(DomainName)('acme.dev')

    expect<string>(mailboxAddress('hello', domain)).toEqual('hello@acme.dev')
  })
})

describe('normalizeRecipient', () => {
  test('lower-cases and drops the tag', () => {
    expect<string>(normalizeRecipient('Hello+News@Acme.Dev')).toEqual(
      'hello@acme.dev'
    )
  })

  test('leaves an address without a tag as it is', () => {
    expect<string>(normalizeRecipient('billing@acme.dev')).toEqual(
      'billing@acme.dev'
    )
  })
})
