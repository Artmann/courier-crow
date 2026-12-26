import type { NewDeliveryProblem } from '../database/delivery-problem-queries'
import { normalizedAddress } from '../database/stored-address'
import { withBrackets } from '../sending/outgoing-message'

export type DeliveryEvent =
  // Not a problem: delivered or deferred mail, or an event we do not know.
  | { _tag: 'Ignored' }
  | { _tag: 'Problem'; problem: NewDeliveryProblem }
  | { _tag: 'Unreadable'; type: string }

const eventPrefix = 'cf.email.sending.message.'

// The text at a path, or null when there is none. Real events leave out
// fields the docs show, so nothing about the shape is taken for granted.
function textAt(value: unknown, ...path: readonly string[]): string | null {
  let current = value

  for (const key of path) {
    if (typeof current !== 'object' || current === null) {
      return null
    }

    current = Object.getOwnPropertyDescriptor(current, key)?.value
  }

  return typeof current === 'string' && current.trim() !== '' ? current : null
}

function kindOf(type: string, body: unknown): NewDeliveryProblem['kind'] | null {
  switch (type) {
    case `${eventPrefix}bounced`:
      return 'bounced'
    case `${eventPrefix}complained`:
      return 'complained'
    case `${eventPrefix}failed`:
      return 'failed'
    case `${eventPrefix}rejected`:
      return textAt(body, 'payload', 'rejection', 'reason') === 'suppressed' ? 'blocked' : 'failed'
    default:
      return null
  }
}

// Reads one event of Cloudflare's email.sending source:
// developers.cloudflare.com/email-service/reference/event-subscriptions/
export function readDeliveryEvent(body: unknown): DeliveryEvent {
  const type = textAt(body, 'type')

  if (type === null) {
    return { _tag: 'Unreadable', type: 'unknown' }
  }

  const kind = kindOf(type, body)

  if (kind === null) {
    return { _tag: 'Ignored' }
  }

  const messageId = textAt(body, 'payload', 'messageId')
  const occurredAt = new Date(textAt(body, 'metadata', 'eventTimestamp') ?? '')
  const recipient = textAt(body, 'payload', 'recipient')

  if (messageId === null || recipient === null || Number.isNaN(occurredAt.getTime())) {
    return { _tag: 'Unreadable', type }
  }

  return {
    _tag: 'Problem',
    problem: {
      detail:
        textAt(body, 'payload', 'delivery', 'smtpResponse') ??
        textAt(body, 'payload', 'bounce', 'reason') ??
        textAt(body, 'payload', 'rejection', 'detail') ??
        textAt(body, 'payload', 'failure', 'reason'),
      isPermanent: textAt(body, 'payload', 'bounce', 'type') === 'hard',
      kind,
      occurredAt: occurredAt.toISOString(),
      providerMessageId: withBrackets(messageId),
      recipient: normalizedAddress(recipient)
    }
  }
}
