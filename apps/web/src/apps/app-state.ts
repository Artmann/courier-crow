import type { AppLogEntry } from '../api/types'
import { sentLabel } from '../delivery/delivery-problems'

type LoggedState = Pick<AppLogEntry, 'deliveryProblemKind' | 'isOutcomeUncertain' | 'state'>

function labelOfSent({ deliveryProblemKind }: LoggedState) {
  return sentLabel(
    deliveryProblemKind === undefined || deliveryProblemKind === null ? [] : [deliveryProblemKind]
  )
}

// What the log says about a message. A failure that may have reached the
// recipient says so instead of "Failed".
export function appStateLabel(message: LoggedState): string {
  switch (message.state) {
    case 'failed':
      return message.isOutcomeUncertain ? 'May have been sent' : 'Failed'
    case 'queued':
      return 'Sending…'
    case 'sent':
      return labelOfSent(message)
  }
}

export function appStateTone(message: LoggedState): string {
  switch (message.state) {
    case 'failed':
      return message.isOutcomeUncertain
        ? 'text-amber-700 dark:text-amber-300'
        : 'text-red-700 dark:text-red-300'
    case 'queued':
      return 'text-muted-foreground'
    case 'sent':
      return labelOfSent(message) === 'Sent'
        ? 'text-foreground'
        : 'text-amber-700 dark:text-amber-300'
  }
}
