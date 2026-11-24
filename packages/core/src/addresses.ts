import { Option, Schema, SchemaGetter } from 'effect'

import { emailPattern } from './mail-rules'

const domainPattern =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/

// RFC 1035: a label is at most 63 characters, a name at most 253 as text.
const maxLabelLength = 63
const maxDomainNameLength = 253

export const domainNameTooLongMessage = 'Expected a domain name of at most 253 characters'

export function isDomainNameTooLong(value: string): boolean {
  return (
    value.length > maxDomainNameLength ||
    value.split('.').some((label) => label.length > maxLabelLength)
  )
}

export const DomainName = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(domainPattern, {
      message: 'Expected a domain name such as "acme.dev"'
    }),
    Schema.makeFilter((value: string) => !isDomainNameTooLong(value), {
      message: domainNameTooLongMessage
    })
  ),
  Schema.brand('DomainName')
)
export type DomainName = typeof DomainName.Type

export const EmailAddress = Schema.String.pipe(
  Schema.encode({
    decode: SchemaGetter.transform((value: string) => value.toLowerCase()),
    encode: SchemaGetter.passthrough()
  }),
  Schema.check(
    Schema.isPattern(emailPattern, {
      message: 'Expected a valid email address'
    }),
    // RFC 5321 limits a path to 256 characters, brackets included. A longer
    // value cannot be mail, and it keeps a stored row small.
    Schema.isMaxLength(254, { message: 'Expected a valid email address' })
  ),
  Schema.brand('EmailAddress')
)
export type EmailAddress = typeof EmailAddress.Type

// An address the API stored earlier. It was checked against the pattern of
// that time; today's pattern may refuse it. It is passed on as it is, so the
// state stays readable and such an address can still be removed. Only for
// what the API reads back and for removing it, never for a new address.
export const StoredEmailAddress = Schema.String.pipe(Schema.brand('EmailAddress'))

const decodeEmailAddress = Schema.decodeUnknownSync(EmailAddress)

export function mailboxAddress(
  localPart: string,
  domain: DomainName
): EmailAddress {
  return decodeEmailAddress(`${localPart}@${domain}`)
}

const decodeEmailAddressOption = Schema.decodeUnknownOption(EmailAddress)

// Total: returns none for anything that is not a valid address. Never throws.
export function normalizeRecipient(address: string): Option.Option<EmailAddress> {
  const separator = address.lastIndexOf('@')

  if (separator === -1) {
    return Option.none()
  }

  const localPart = address.slice(0, separator)
  const domain = address.slice(separator + 1)
  const tagStart = localPart.indexOf('+')
  const untagged = tagStart === -1 ? localPart : localPart.slice(0, tagStart)

  return decodeEmailAddressOption(`${untagged}@${domain}`)
}
