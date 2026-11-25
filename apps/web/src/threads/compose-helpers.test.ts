import { formatSize, replySubject } from '@couriercrow/core/mail-rules'
import { describe, expect, it } from 'bun:test'

import type { Message } from '../api/types'
import {
  attachmentLimitMessage,
  commitRecipients,
  invalidAddressMessage,
  parseRecipients,
  replyTarget
} from './compose-helpers'

function message(overrides: Partial<Message>): Message {
  return {
    attachments: [],
    authentication: null,
    cc: [],
    createdAt: '2020-03-01T10:42:00Z',
    failureReason: null,
    from: { address: 'sam@lee.co', name: 'Sam Lee' },
    html: null,
    id: 'm1',
    isOutcomeUncertain: false,
    isParsed: true,
    isTruncated: false,
    replyTo: [],
    rfcMessageId: null,
    sentAt: null,
    state: 'received',
    subject: 'Pricing',
    text: '',
    to: ['hello@acme.dev'],
    ...overrides
  }
}

describe('formatSize', () => {
  it('writes sizes for people', () => {
    expect(formatSize(0)).toEqual('0 B')
    expect(formatSize(512)).toEqual('512 B')
    expect(formatSize(1536)).toEqual('1.5 KiB')
    expect(formatSize(10 * 1024)).toEqual('10 KiB')
    expect(formatSize(3 * 1024 * 1024)).toEqual('3 MiB')
  })
})

describe('parseRecipients', () => {
  it('splits on commas, semicolons and line breaks', () => {
    expect(parseRecipients('a@b.co, c@d.co; e@f.co\ng@h.co')).toEqual({
      invalid: [],
      valid: ['a@b.co', 'c@d.co', 'e@f.co', 'g@h.co']
    })
  })

  it('reads the address out of a name with angle brackets', () => {
    expect(parseRecipients('Sam Lee <sam@lee.co>')).toEqual({
      invalid: [],
      valid: ['sam@lee.co']
    })
  })

  it('reports the values that are not email addresses', () => {
    expect(parseRecipients('sam, ok@lee.co, @x.co, a b@c.co')).toEqual({
      invalid: ['sam', '@x.co', 'a b@c.co'],
      valid: ['ok@lee.co']
    })
  })

  it('refuses an address with an angle bracket left in it', () => {
    expect(parseRecipients('sam<x@lee.co, sam@lee.co>, ok@lee.co')).toEqual({
      invalid: ['sam<x@lee.co', 'sam@lee.co>'],
      valid: ['ok@lee.co']
    })
  })

  it('ignores empty parts', () => {
    expect(parseRecipients(' , ,')).toEqual({ invalid: [], valid: [] })
  })

  it('writes the message for an invalid address', () => {
    expect(invalidAddressMessage('sam')).toEqual(
      '"sam" is not a valid email address. Check it and try again.'
    )
  })
})

describe('commitRecipients', () => {
  it('adds the addresses once and keeps what is not an address', () => {
    expect(
      commitRecipients(['a@b.co'], 'a@b.co, c@d.co, oops')
    ).toEqual({
      error: '"oops" is not a valid email address. Check it and try again.',
      recipients: ['a@b.co', 'c@d.co'],
      text: 'oops'
    })
  })

  it('has no error when everything is an address', () => {
    expect(commitRecipients([], 'c@d.co')).toEqual({
      error: null,
      recipients: ['c@d.co'],
      text: ''
    })
  })
})

describe('replySubject', () => {
  it('adds Re: once', () => {
    expect(replySubject('Pricing')).toEqual('Re: Pricing')
    expect(replySubject('Re: Pricing')).toEqual('Re: Pricing')
    expect(replySubject('RE: re: Pricing')).toEqual('Re: Pricing')
    expect(replySubject('')).toEqual('Re: (no subject)')
  })
})

describe('replyTarget', () => {
  it('answers the sender of the newest received message', () => {
    const target = replyTarget([
      message({ id: 'm1' }),
      message({
        from: { address: 'hello@acme.dev', name: null },
        id: 'm2',
        state: 'sent',
        to: ['sam@lee.co']
      }),
      message({ from: { address: 'ana@lee.co', name: 'Ana' }, id: 'm3' })
    ])

    expect(target).toEqual({ messageId: 'm3', to: ['ana@lee.co'] })
  })

  it('answers the first Reply-To address instead of the sender', () => {
    const target = replyTarget([
      message({
        from: { address: 'noreply@forms.example', name: null },
        id: 'm1',
        replyTo: ['customer@example.com', 'other@example.com']
      })
    ])

    expect(target).toEqual({ messageId: 'm1', to: ['customer@example.com'] })
  })

  it('answers the recipients of our own message when nothing was received', () => {
    const target = replyTarget([
      message({
        from: { address: 'hello@acme.dev', name: null },
        id: 'm1',
        state: 'sent',
        to: ['sam@lee.co']
      }),
      message({ id: 'm2', state: 'draft' })
    ])

    expect(target).toEqual({ messageId: 'm1', to: ['sam@lee.co'] })
  })

  it('has no target in a thread of drafts', () => {
    expect(replyTarget([message({ state: 'draft' })])).toEqual(null)
  })
})

describe('attachmentLimitMessage', () => {
  const mebibyte = 1024 * 1024

  it('is empty up to the limit', () => {
    expect(attachmentLimitMessage(25 * mebibyte)).toEqual(null)
  })

  it('names the size and the limit', () => {
    expect(attachmentLimitMessage(30 * mebibyte + 1)).toEqual(
      'This message is 31 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'
    )
  })
})
