import { Option, Schema, SchemaGetter } from 'effect'

import { emailPattern } from './mail-rules'

const domainPattern =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/

export const DomainName = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(domainPattern, {
      message: 'Expected a domain name such as "acme.dev"'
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
