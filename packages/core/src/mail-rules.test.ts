import { describe, expect, test } from 'bun:test'

import {
  emailPattern,
  encodedSizeInBytes,
  formatSize,
  replySubject,
  sendLimits,
  stripControlCharacters,
  tooLargeMessage
} from './mail-rules'

describe('sendLimits', () => {
  test('are the limits of the sending service and the store', () => {
    expect(sendLimits).toEqual({
      attachmentCount: 32,
      htmlBytes: 500_000,
      recipientCount: 50,
      sizeInBytes: 25 * 1024 * 1024,
      subjectLength: 1000,
      textBytes: 500_000
    })
  })
})

describe('emailPattern', () => {
  test('takes an address and refuses what is not one', () => {
    expect(
      ['sam@lee.co', 'sam', '@x.co', 'a b@c.co', 'sam@lee'].map((value) =>
        emailPattern.test(value)
      )
    ).toEqual([true, false, false, false, false])
  })

  test('refuses the characters that separate or wrap addresses', () => {
    expect(
      ['a<b@c.co', 'sam@lee.co>', 'a,b@c.co', 'sam@lee.co;x', 'sam@le<e.co'].map(
        (value) => emailPattern.test(value)
      )
    ).toEqual([false, false, false, false, false])
  })

  test('refuses quotes and control characters', () => {
    expect(
      ['"sam"@lee.co', 'sam@lee.co"', 'sa\u0000m@lee.co', 'sam@lee.c\u007fo'].map(
        (value) => emailPattern.test(value)
      )
    ).toEqual([false, false, false, false])
  })
})

describe('encodedSizeInBytes', () => {
  test('counts 4 bytes for every 3', () => {
    expect([0, 3, 4, 19_660_800].map(encodedSizeInBytes)).toEqual([
      0, 4, 6, 25 * 1024 * 1024
    ])
  })
})

describe('formatSize', () => {
  test('uses B, KiB and MiB', () => {
    expect(
      [0, 512, 1536, 10 * 1024, 3 * 1024 * 1024].map(formatSize)
    ).toEqual(['0 B', '512 B', '1.5 KiB', '10 KiB', '3 MiB'])
  })
})

describe('replySubject', () => {
  test('adds Re: once', () => {
    expect(
      ['Pricing', 'Re: Pricing', 'RE: re: Pricing', '', '  '].map(replySubject)
    ).toEqual([
      'Re: Pricing',
      'Re: Pricing',
      'Re: Pricing',
      'Re: (no subject)',
      'Re: (no subject)'
    ])
  })

  test('keeps the subject on one line', () => {
    expect(replySubject('Hi\r\nBcc: evil@example.com')).toEqual(
      'Re: Hi Bcc: evil@example.com'
    )
  })
})

describe('stripControlCharacters', () => {
  test('removes control characters or replaces them', () => {
    expect([
      stripControlCharacters('a\u0000b\r\nc'),
      stripControlCharacters('a\tb', ' ')
    ]).toEqual(['abc', 'a b'])
  })
})

describe('tooLargeMessage', () => {
  test('gives the size as sent in whole MiB', () => {
    expect(tooLargeMessage(26 * 1024 * 1024 + 1)).toEqual(
      'This message is 27 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'
    )
  })
})
