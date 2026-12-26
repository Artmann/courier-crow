import { blockedAddressReason, dailyLimitReason, rateLimitReason } from './mail-sender'

export const dailyLimitMessage =
  "Cloudflare's daily sending limit for this account is reached. The message is saved under Failed. Retry tomorrow, or ask Cloudflare to raise the limit."
export const rateLimitMessage =
  'Cloudflare is limiting how fast this account can send. The message is saved under Failed. Wait a minute and retry.'

// The part of a message the notice needs. Stored and outgoing messages both
// have it.
interface NoticeInput {
  cc: readonly string[]
  failureReason: string | null
  isOutcomeUncertain: boolean
  state: 'draft' | 'failed' | 'queued' | 'received' | 'sent'
  to: readonly string[]
}

// How the one who sent the message sends it again: a person with Retry in a
// mailbox, an app by sending with the same idempotency key.
type SentBy = 'app' | 'person'

const advice = {
  app: {
    blocked:
      'Check the address. Sending again with the same idempotencyKey works only after the block ends.',
    dailyLimit:
      "Cloudflare's daily sending limit for this account is reached. Send it again tomorrow with the same idempotencyKey, or ask Cloudflare to raise the limit.",
    rateLimit:
      'Cloudflare is limiting how fast this account can send. Wait a minute and send it again with the same idempotencyKey.',
    refused: 'Send it again with the same idempotencyKey to retry.',
    uncertain: 'Check with the recipient before sending it again with allowDuplicate.'
  },
  person: {
    blocked: 'Check the address. Retry works only after the block ends.',
    dailyLimit: dailyLimitMessage,
    rateLimit: rateLimitMessage,
    refused: 'It is saved under Failed. Open it and choose Retry.',
    uncertain: 'Check with the recipient before sending it again.'
  }
} as const

// "sam@lee.co", or "sam@lee.co and 2 more".
function recipientLabel(message: NoticeInput): string {
  const everyone = [...message.to, ...message.cc]
  const others = everyone.length - 1

  return others <= 0
    ? (everyone[0] ?? 'the recipient')
    : `${everyone[0]} and ${others} more`
}

// What to tell the sender about a message that failed. Null for the others.
// The send and retry answers, the thread view and an app's log all use this
// one text.
export function failureNotice(
  message: NoticeInput,
  sentBy: SentBy = 'person'
): string | null {
  if (message.state !== 'failed') {
    return null
  }

  const texts = advice[sentBy]

  if (message.isOutcomeUncertain) {
    return `We could not confirm that the message to ${recipientLabel(message)} was sent. ${texts.uncertain}`
  }

  const reason = message.failureReason ?? 'the reason is unknown'

  // Cloudflare refuses the whole send when one of the recipients is blocked,
  // and does not say which one.
  if (reason === blockedAddressReason) {
    const everyone =
      message.to.length + message.cc.length > 1
        ? ' One blocked address stops the message for everyone.'
        : ''

    return `The message to ${recipientLabel(message)} was not sent.${everyone} Cloudflare blocks an address for a while after mail to it bounced or was marked as spam. ${texts.blocked}`
  }

  if (reason === dailyLimitReason) {
    return texts.dailyLimit
  }

  if (reason === rateLimitReason) {
    return texts.rateLimit
  }

  return `The message to ${recipientLabel(message)} was not sent: ${reason}. ${texts.refused}`
}
