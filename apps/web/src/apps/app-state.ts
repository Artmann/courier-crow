import type { AppLogEntry } from '../api/types'

// What the log says about a message. A failure that may have reached the
// recipient says so instead of "Failed".
export function appStateLabel(
  message: Pick<AppLogEntry, 'isOutcomeUncertain' | 'state'>
): string {
  switch (message.state) {
    case 'failed':
      return message.isOutcomeUncertain ? 'May have been sent' : 'Failed'
    case 'queued':
      return 'Sending…'
    case 'sent':
      return 'Sent'
  }
}

export function appStateTone(
  message: Pick<AppLogEntry, 'isOutcomeUncertain' | 'state'>
): string {
  switch (message.state) {
    case 'failed':
      return message.isOutcomeUncertain
        ? 'text-amber-700 dark:text-amber-300'
        : 'text-red-700 dark:text-red-300'
    case 'queued':
      return 'text-muted-foreground'
    case 'sent':
      return 'text-foreground'
  }
}
