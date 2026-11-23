import { dailyLimitReason, rateLimitReason } from './mail-sender'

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

// "sam@lee.co", or "sam@lee.co and 2 more".
function recipientLabel(message: NoticeInput): string {
  const everyone = [...message.to, ...message.cc]
  const others = everyone.length - 1

  return others <= 0
    ? (everyone[0] ?? 'the recipient')
    : `${everyone[0]} and ${others} more`
}

// What to tell the person about a message that failed. Null for the others.
// The send and retry answers and the thread view all use this one text.
export function failureNotice(message: NoticeInput): string | null {
  if (message.state !== 'failed') {
    return null
  }

  if (message.isOutcomeUncertain) {
    return `We could not confirm that the message to ${recipientLabel(message)} was sent. Check with the recipient before sending it again.`
  }

  const reason = message.failureReason ?? 'the reason is unknown'

  if (reason === dailyLimitReason) {
    return dailyLimitMessage
  }

  if (reason === rateLimitReason) {
    return rateLimitMessage
  }

  return `The message to ${recipientLabel(message)} was not sent: ${reason}. It is saved under Failed. Open it and choose Retry.`
}
