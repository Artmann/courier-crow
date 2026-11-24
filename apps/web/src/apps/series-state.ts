import type { EnrollmentState, EnrollmentStep } from '../api/types'

export function enrollmentStateLabel(state: EnrollmentState): string {
  switch (state) {
    case 'active':
      return 'Active'
    case 'cancelled':
      return 'Cancelled'
    case 'finished':
      return 'Finished'
    case 'unsubscribed':
      return 'Unsubscribed'
  }
}

export function enrollmentStateTone(state: EnrollmentState): string {
  switch (state) {
    case 'active':
      return 'text-foreground'
    case 'cancelled':
    case 'finished':
      return 'text-muted-foreground'
    case 'unsubscribed':
      return 'text-amber-700 dark:text-amber-300'
  }
}

// A failure that may have reached the person says so instead of "Failed".
export function stepStateLabel(step: Pick<EnrollmentStep, 'isOutcomeUncertain' | 'state'>): string {
  switch (step.state) {
    case 'failed':
      return step.isOutcomeUncertain ? 'May have been sent' : 'Failed'
    case 'queued':
      return 'Sending…'
    case 'scheduled':
      return 'Scheduled'
    case 'sent':
      return 'Sent'
    case 'skipped':
      return 'Skipped'
  }
}

export function stepStateTone(step: Pick<EnrollmentStep, 'isOutcomeUncertain' | 'state'>): string {
  switch (step.state) {
    case 'failed':
      return step.isOutcomeUncertain
        ? 'text-amber-700 dark:text-amber-300'
        : 'text-red-700 dark:text-red-300'
    case 'queued':
    case 'scheduled':
    case 'skipped':
      return 'text-muted-foreground'
    case 'sent':
      return 'text-foreground'
  }
}

export function fullTime(value: string): string {
  const date = new Date(value)

  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}
