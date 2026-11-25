import { DomainName, EmailAddress } from '@couriercrow/core'
import { Option, Schema } from 'effect'

// Addresses read back from the database. They were checked when they were
// written, against the pattern of that time. A later, stricter pattern must
// not make stored mail unreadable, so an address that does not match today's
// pattern is returned as it was stored instead of throwing.

const decodeEmailAddress = Schema.decodeUnknownOption(EmailAddress)

export function storedAddress(value: string): EmailAddress {
  const decoded = decodeEmailAddress(value)

  return Option.isSome(decoded) ? decoded.value : (value as EmailAddress)
}

// A JSON list of addresses as stored. Anything that is not a string is left
// out.
export function storedAddresses(json: string): EmailAddress[] {
  let parsed: unknown

  try {
    parsed = JSON.parse(json)
  } catch {
    return []
  }

  return Array.isArray(parsed)
    ? parsed.flatMap((item) => (typeof item === 'string' ? [storedAddress(item)] : []))
    : []
}

const decodeDomainName = Schema.decodeUnknownOption(DomainName)

// A domain read back from the database, by the same rule as addresses: one
// that a later, stricter check refuses is returned as it was stored.
export function storedDomain(value: string): DomainName {
  const decoded = decodeDomainName(value)

  return Option.isSome(decoded) ? decoded.value : (value as DomainName)
}

// How an address someone typed is compared with stored ones, without the
// pattern: trimmed and lower-cased, as EmailAddress stores it.
export function normalizedAddress(value: string): EmailAddress {
  return value.trim().toLowerCase() as EmailAddress
}
