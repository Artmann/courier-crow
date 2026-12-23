type TimeOptions = {
  locale?: string
  now: Date
  timeZone?: string
}

const millisecondsPerDay = 86_400_000

// Calendar days in the reader's time zone between a time and now.
export function daysAgo(
  date: Date,
  now: Date,
  options: { locale?: string | undefined; timeZone?: string | undefined } = {}
): number {
  return (
    dayNumber(now, options.timeZone, options.locale) -
    dayNumber(date, options.timeZone, options.locale)
  )
}

export function formatParticipants(participants: string[]): string {
  if (participants.length === 0) {
    return 'No sender'
  }

  if (participants.length <= 3) {
    return participants.join(', ')
  }

  return `${participants.slice(0, 2).join(', ')} +${participants.length - 2}`
}

export function formatThreadTime(value: string, options: TimeOptions): string {
  const date = new Date(value)
  const { locale, now, timeZone } = options

  if (Number.isNaN(date.getTime())) {
    return ''
  }

  const days = daysAgo(date, now, { locale, timeZone })

  if (days <= 0) {
    return date.toLocaleTimeString(locale, {
      hour: '2-digit',
      minute: '2-digit',
      timeZone
    })
  }

  if (days < 7) {
    return date.toLocaleDateString(locale, { timeZone, weekday: 'short' })
  }

  if (yearOf(date, timeZone) === yearOf(now, timeZone)) {
    return date.toLocaleDateString(locale, {
      day: 'numeric',
      month: 'short',
      timeZone
    })
  }

  return date.toLocaleDateString(locale, {
    day: 'numeric',
    month: 'short',
    timeZone,
    year: 'numeric'
  })
}

// Counts calendar days in the reader's time zone, so "yesterday" is the same
// answer for 23:50 and 00:10.
function dayNumber(
  date: Date,
  timeZone: string | undefined,
  locale: string | undefined
): number {
  const parts = new Intl.DateTimeFormat(locale ?? 'en-US', {
    day: 'numeric',
    month: 'numeric',
    timeZone,
    year: 'numeric'
  }).formatToParts(date)

  const part = (type: string) =>
    Number(parts.find((candidate) => candidate.type === type)?.value)

  return Math.floor(
    Date.UTC(part('year'), part('month') - 1, part('day')) / millisecondsPerDay
  )
}

function yearOf(date: Date, timeZone: string | undefined): number {
  return Number(
    new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).format(date)
  )
}
