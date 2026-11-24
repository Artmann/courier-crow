import { describe, expect, test } from 'bun:test'

import {
  characterCount,
  emailPattern,
  encodedSizeInBytes,
  fillPlaceholders,
  findPlaceholders,
  findStepsProblem,
  firstNameOf,
  formatDuration,
  formatSize,
  isContactStatus,
  maxEnrollmentRequestBytes,
  notAStatusMessage,
  parseDuration,
  snippetTooLongMessage,
  replySubject,
  sendLimits,
  seriesLimits,
  stripControlCharacters,
  tooLargeMessage
} from './mail-rules'

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour

describe('seriesLimits', () => {
  test('are the limits of a series', () => {
    expect(seriesLimits).toEqual({
      keyLength: 200,
      lastStepAfterMilliseconds: 90 * day,
      nameLength: 100,
      stepCount: 10
    })
  })
})

describe('maxEnrollmentRequestBytes', () => {
  test('takes the largest enrolment even when JSON escapes every character', () => {
    // A quote becomes \" in JSON: twice the bytes.
    const step = {
      after: '90 days',
      html: '"'.repeat(sendLimits.htmlBytes),
      subject: 's'.repeat(sendLimits.subjectLength),
      text: '"'.repeat(sendLimits.textBytes)
    }
    const body = JSON.stringify({
      key: 'k'.repeat(seriesLimits.keyLength),
      series: 'n'.repeat(seriesLimits.nameLength),
      steps: Array.from({ length: seriesLimits.stepCount }, () => step),
      to: 'someone@example.com'
    })

    expect({
      fits: new TextEncoder().encode(body).byteLength <= maxEnrollmentRequestBytes,
      limit: maxEnrollmentRequestBytes
    }).toEqual({ fits: true, limit: 2 * 10 * (500_000 + 500_000) + 64 * 1024 })
  })
})

describe('parseDuration', () => {
  test('reads minutes, hours and days, in the singular too', () => {
    expect(
      ['0 minutes', '1 minute', '90 minutes', '1 hour', '12 hours', '1 day', '3 days', ' 3 days '].map(
        parseDuration
      )
    ).toEqual([0, minute, 90 * minute, hour, 12 * hour, day, 3 * day, 3 * day])
  })

  test('refuses what is not a duration', () => {
    expect(
      ['3 weeks', '3days', '-1 days', '1.5 days', 'days', '', '3  days', '1234567 days', '3 Days'].map(
        parseDuration
      )
    ).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined
    ])
  })
})

describe('formatDuration', () => {
  test('uses the largest whole unit', () => {
    expect([0, minute, 90 * minute, 2 * hour, day, 120 * day, 25 * hour].map(formatDuration)).toEqual([
      '0 minutes',
      '1 minute',
      '90 minutes',
      '2 hours',
      '1 day',
      '120 days',
      '25 hours'
    ])
  })
})

describe('findStepsProblem', () => {
  const step = (after: string) => ({ after })

  test('accepts steps in order within the limits', () => {
    expect(
      findStepsProblem([step('0 minutes'), step('3 days'), step('3 days'), step('90 days')])
    ).toEqual(undefined)
  })

  test('needs a step', () => {
    expect(findStepsProblem([])).toEqual('A series needs at least one step.')
  })

  test('refuses more than 10 steps', () => {
    expect(findStepsProblem(Array.from({ length: 12 }, () => step('1 day')))).toEqual(
      'A series can have at most 10 steps. This one has 12.'
    )
  })

  test('refuses a step without a subject', () => {
    expect(
      findStepsProblem([
        { after: '1 day', subject: 'Hi' },
        { after: '2 days', subject: '  ' }
      ])
    ).toEqual('Step 2 needs a subject.')
  })

  test('refuses a subject that is only control characters, as the API cleans them away', () => {
    expect(findStepsProblem([{ after: '1 day', subject: '\r\n\t\u0000' }])).toEqual(
      'Step 1 needs a subject.'
    )
  })

  test('refuses a duration it cannot read', () => {
    expect(findStepsProblem([step('1 day'), step('3 weeks')])).toEqual(
      '"3 weeks" is not a duration. Use minutes, hours or days, for example "3 days".'
    )
  })

  test('refuses steps out of order', () => {
    expect(findStepsProblem([step('1 day'), step('5 days'), step('2 days')])).toEqual(
      'Steps must be in order of time. Step 3 (2 days) comes before step 2 (5 days).'
    )
  })

  test('refuses a last step past 90 days', () => {
    expect(findStepsProblem([step('1 day'), step('120 days')])).toEqual(
      'The last step is 120 days after enrolment. The limit is 90 days.'
    )
  })
})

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

  test('refuses dots at the ends of the local part, two dots in a row, and a domain ending in a dot', () => {
    expect(
      ['.kim@acme.dev', 'kim.@acme.dev', 'k..im@acme.dev', 'kim@acme.dev.', 'kim@acme..dev', 'k.i.m@mail.acme.dev'].map(
        (value) => emailPattern.test(value)
      )
    ).toEqual([false, false, false, false, false, true])
  })

  test('refuses zero-width characters', () => {
    expect(
      [
        'ki\u200bm@acme.dev',
        'kim@ac\u200cme.dev',
        'kim\u200d@acme.dev',
        'k\u2060im@acme.dev',
        '\ufeffkim@acme.dev'
      ].map((value) => emailPattern.test(value))
    ).toEqual([false, false, false, false, false])
  })

  test('the pattern is written with \\u escapes, so its source has no invisible characters', async () => {
    const source = await Bun.file(new URL('./mail-rules.ts', import.meta.url)).text()
    const invisible = /[\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/u

    expect(invisible.test(source)).toEqual(false)
  })

  test('refuses the soft hyphen and the bidirectional format characters', () => {
    const characters = [
      0x00ad, 0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066,
      0x2067, 0x2068, 0x2069
    ]

    expect(
      characters.flatMap((code) => {
        const character = String.fromCodePoint(code)

        return [`ki${character}m@acme.dev`, `kim@ac${character}me.dev`].map((value) =>
          emailPattern.test(value)
        )
      })
    ).toEqual(characters.flatMap(() => [false, false]))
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

describe('contact statuses', () => {
  test('knows the six statuses and names them all when a value is not one', () => {
    expect([
      isContactStatus('not interested'),
      isContactStatus('customer'),
      isContactStatus('Customer'),
      isContactStatus('lead'),
      notAStatusMessage('lead')
    ]).toEqual([
      true,
      true,
      false,
      false,
      '"lead" is not a status. Use none, contacted, replied, interested, not interested or customer.'
    ])
  })
})

describe('fillPlaceholders', () => {
  test('fills the known placeholders that have a value and leaves the rest as written', () => {
    expect([
      fillPlaceholders('Hi {{firstName}}, I am {{myName}}. {{ name }} {{company}}', {
        firstName: 'Ada',
        myName: 'Chris',
        name: 'Ada Lovelace'
      }),
      fillPlaceholders('Hi {{firstName}} ({{name}}), {{myName}}', {
        firstName: null,
        myName: 'Chris',
        name: ''
      }),
      fillPlaceholders('Hi {{FirstName}} {{firstName', { firstName: 'Ada', myName: null, name: null })
    ]).toEqual([
      'Hi Ada, I am Chris. Ada Lovelace {{company}}',
      'Hi {{firstName}} ({{name}}), Chris',
      'Hi {{FirstName}} {{firstName'
    ])
  })
})

describe('findPlaceholders', () => {
  test('finds every {{…}} with where it starts and ends', () => {
    expect([
      findPlaceholders('Hi {{firstName}}, see {{ company }}.\n{{}}'),
      findPlaceholders('No placeholders, just { braces }.')
    ]).toEqual([
      [
        { end: 16, start: 3, text: '{{firstName}}' },
        { end: 35, start: 22, text: '{{ company }}' },
        { end: 41, start: 37, text: '{{}}' }
      ],
      []
    ])
  })
})

describe('firstNameOf', () => {
  test('is the first word of a name, or null without one', () => {
    expect([
      firstNameOf('Ada Lovelace'),
      firstNameOf('  Grace  '),
      firstNameOf(''),
      firstNameOf(null)
    ]).toEqual(['Ada', 'Grace', null, null])
  })
})

describe('snippetTooLongMessage', () => {
  test('gives the length with a thousands separator, counted in characters', () => {
    expect([characterCount('a😀b'), snippetTooLongMessage(12345)]).toEqual([
      3,
      'A snippet can be at most 10,000 characters. This one has 12,345.'
    ])
  })
})

describe('tooLargeMessage', () => {
  test('gives the size as sent in whole MiB', () => {
    expect(tooLargeMessage(26 * 1024 * 1024 + 1)).toEqual(
      'This message is 27 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'
    )
  })
})
