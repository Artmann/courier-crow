import { expect, test } from 'bun:test'
import type { EmailAddress } from '@couriercrow/core'

import type { NewDeliveryProblem } from '../database/delivery-problem-queries'
import { readDeliveryEvent } from './read-event'

// The bounced event of Cloudflare's docs, with the message id in the form a
// real account gave.
const metadata = { eventTimestamp: '2026-12-26T15:02:07.935Z' }
const payload = { messageId: '<mZSZ@acme.dev>', recipient: 'anna@example.com' }
const type = (event: string) => `cf.email.sending.message.${event}`

const bounced = {
  metadata,
  payload: {
    ...payload,
    bounce: {
      classification: 'permanent_failure',
      reason: '550 5.1.1 User unknown',
      type: 'hard'
    },
    delivery: { smtpResponse: '550 5.1.1 User unknown', status: 'bounced' }
  },
  type: type('bounced')
}

function problem(changes: Partial<NewDeliveryProblem>) {
  return {
    _tag: 'Problem' as const,
    problem: {
      detail: null,
      isPermanent: false,
      kind: 'bounced' as const,
      occurredAt: '2026-12-26T15:02:07.935Z',
      providerMessageId: '<mZSZ@acme.dev>',
      recipient: 'anna@example.com' as EmailAddress,
      ...changes
    }
  }
}

test.each([
  [
    'a hard bounce',
    bounced,
    problem({ detail: '550 5.1.1 User unknown', isPermanent: true })
  ],
  ['a bounce with only what is needed', { metadata, payload, type: type('bounced') }, problem({})],
  [
    'a soft bounce with its reason alone',
    { metadata, payload: { ...payload, bounce: { reason: 'full', type: 'soft' } }, type: type('bounced') },
    problem({ detail: 'full' })
  ],
  [
    'a complaint',
    { metadata, payload: { ...payload, complaint: { type: 'abuse' } }, type: type('complained') },
    problem({ kind: 'complained' })
  ],
  [
    'a failure',
    { metadata, payload: { ...payload, failure: { reason: 'delivery_failed' } }, type: type('failed') },
    problem({ detail: 'delivery_failed', kind: 'failed' })
  ],
  [
    'a blocked recipient',
    {
      metadata,
      payload: { ...payload, rejection: { detail: 'Recipient is suppressed', reason: 'suppressed' } },
      type: type('rejected')
    },
    problem({ detail: 'Recipient is suppressed', kind: 'blocked' })
  ],
  [
    'a rejection for another reason',
    { metadata, payload: { ...payload, rejection: { reason: 'policy' } }, type: type('rejected') },
    problem({ kind: 'failed' })
  ],
  [
    'a rejection without a reason',
    { metadata, payload, type: type('rejected') },
    problem({ kind: 'failed' })
  ],
  [
    'a message id without brackets',
    { metadata, payload: { ...payload, messageId: 'mZSZ@acme.dev' }, type: type('bounced') },
    problem({})
  ],
  [
    'optional parts of another type',
    { metadata, payload: { ...payload, bounce: 'hard', delivery: null }, type: type('bounced') },
    problem({})
  ],
  ['delivered mail', { metadata, payload, type: type('delivered') }, { _tag: 'Ignored' as const }],
  ['deferred mail', { metadata, payload, type: type('deferred') }, { _tag: 'Ignored' as const }],
  ['another service', { type: 'cf.r2.bucket.created' }, { _tag: 'Ignored' as const }],
  [
    'an event without a recipient',
    { metadata, payload: { messageId: '<mZSZ@acme.dev>' }, type: type('bounced') },
    { _tag: 'Unreadable' as const, type: type('bounced') }
  ],
  [
    'an event with a time that is none',
    { metadata: { eventTimestamp: 'soon' }, payload, type: type('bounced') },
    { _tag: 'Unreadable' as const, type: type('bounced') }
  ],
  ['null', null, { _tag: 'Unreadable' as const, type: 'unknown' }],
  ['text', 'text', { _tag: 'Unreadable' as const, type: 'unknown' }],
  ['an empty object', {}, { _tag: 'Unreadable' as const, type: 'unknown' }]
])('reads %s', (_name, body, expected) => {
  expect(readDeliveryEvent(body)).toEqual(expected)
})
