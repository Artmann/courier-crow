import { describe, expect, it } from 'bun:test'

import { formatParticipants, formatThreadTime } from './format-thread'

const now = new Date('2026-11-23T14:00:00Z')

function format(value: string, timeZone = 'UTC') {
  return formatThreadTime(value, { locale: 'en-GB', now, timeZone })
}

describe('formatThreadTime', () => {
  it('shows the time for today', () => {
    expect(format('2026-11-23T10:42:00Z')).toEqual('10:42')
  })

  it('shows the weekday for the last 7 days', () => {
    expect(format('2026-11-17T10:42:00Z')).toEqual('Tue')
    expect(format('2026-11-22T23:59:00Z')).toEqual('Sun')
  })

  it('shows day and month earlier this year', () => {
    expect(format('2026-11-16T10:42:00Z')).toEqual('16 Nov')
    expect(format('2026-01-05T10:42:00Z')).toEqual('5 Jan')
  })

  it('shows the year for earlier years', () => {
    expect(format('2025-11-12T10:42:00Z')).toEqual('12 Nov 2025')
  })

  it('uses the time zone of the reader to decide what today is', () => {
    expect(format('2026-11-22T23:30:00Z', 'Europe/Stockholm')).toEqual('00:30')
    expect(format('2026-11-22T23:30:00Z', 'UTC')).toEqual('Sun')
    expect(format('2026-11-23T00:30:00Z', 'Europe/Stockholm')).toEqual('01:30')
  })
})

describe('formatThreadTime with a bad value', () => {
  it('returns an empty string for an invalid date', () => {
    expect(format('not a date')).toEqual('')
    expect(format('')).toEqual('')
  })
})

describe('formatParticipants', () => {
  it('joins up to three participants', () => {
    expect(formatParticipants(['Sam Lee'])).toEqual('Sam Lee')
    expect(formatParticipants(['Sam Lee', 'Stripe', 'Ana'])).toEqual(
      'Sam Lee, Stripe, Ana'
    )
  })

  it('shows the first two and the number of others when there are more', () => {
    expect(formatParticipants(['A', 'B', 'C', 'D', 'E'])).toEqual('A, B +3')
  })
})
