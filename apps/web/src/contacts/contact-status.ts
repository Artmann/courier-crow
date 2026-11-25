import { contactStatuses } from '@couriercrow/core/mail-rules'

import type { ContactStatus } from '../api/types'

export const statuses: readonly ContactStatus[] = contactStatuses

export function statusLabel(status: ContactStatus): string {
  switch (status) {
    case 'contacted':
      return 'Contacted'

    case 'customer':
      return 'Customer'

    case 'interested':
      return 'Interested'

    case 'none':
      return 'No status'

    case 'not interested':
      return 'Not interested'

    case 'replied':
      return 'Replied'
  }
}

// The colours of a status chip, in light and dark.
export function statusTone(status: ContactStatus): string {
  switch (status) {
    case 'customer':
    case 'interested':
      return 'bg-green-100 text-green-900 dark:bg-green-950 dark:text-green-100'

    case 'none':
    case 'not interested':
      return 'bg-muted text-muted-foreground'

    case 'replied':
      return 'bg-accent-soft text-accent-text'

    default:
      return 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-100'
  }
}
