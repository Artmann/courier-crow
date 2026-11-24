import { Effect, Option, Schema } from 'effect'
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

  test('takes labels of at most 63 characters and at most 253 in total', () => {
    const decode = Schema.decodeUnknownOption(DomainName)
    const longest = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(57)}.dev`

    expect(longest.length).toEqual(253)
    expect([
      Option.isSome(decode(`${'a'.repeat(63)}.dev`)),
      Option.isSome(decode(`${'a'.repeat(64)}.dev`)),
      Option.isSome(decode(longest)),
      Option.isSome(decode(`d${longest}`))
    ]).toEqual([true, false, true, false])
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

  test('takes at most 254 characters, the longest address mail can carry', () => {
    const decode = Schema.decodeUnknownOption(EmailAddress)
    const local = 'a'.repeat(64)
    const domain = `${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(57)}.dev`

    expect(`${local}@${domain}`.length).toEqual(254)
    expect([
      Option.isSome(decode(`${local}@${domain}`)),
      Option.isSome(decode(`${local}x@${domain}`))
    ]).toEqual([true, false])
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
    expect<unknown>(normalizeRecipient('Hello+News@Acme.Dev')).toEqual(
      Option.some('hello@acme.dev')
    )
  })

  test('leaves an address without a tag as it is', () => {
    expect<unknown>(normalizeRecipient('billing@acme.dev')).toEqual(
      Option.some('billing@acme.dev')
    )
  })

  test('lower-cases an upper-case domain', () => {
    expect<unknown>(normalizeRecipient('hello@ACME.DEV')).toEqual(
      Option.some('hello@acme.dev')
    )
  })

  test('drops an empty tag', () => {
    expect<unknown>(normalizeRecipient('hello+@acme.dev')).toEqual(
      Option.some('hello@acme.dev')
    )
  })

  test.each(['+x@acme.dev', 'nobody', 'a@localhost', ''])(
    'returns none for %p without throwing',
    (address) => {
      expect<unknown>(normalizeRecipient(address)).toEqual(Option.none())
    }
  )
})
