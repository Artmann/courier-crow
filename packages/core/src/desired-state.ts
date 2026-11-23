import { Schema } from 'effect'

import { DomainName, EmailAddress, mailboxAddress } from './addresses'
import type { MailConfig } from './config'

export interface DesiredState {
  domains: readonly DomainName[]
  mailboxes: readonly {
    address: EmailAddress
    domain: DomainName
    people: readonly EmailAddress[]
  }[]
  people: readonly { email: EmailAddress; name: string }[]
}

const decodeDomainName = Schema.decodeUnknownSync(DomainName)

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export function desiredState(config: MailConfig): DesiredState {
  const domains = Object.keys(config.domains)
    .map((name) => decodeDomainName(name))
    .sort(compare)

  const mailboxes = domains.flatMap((domain) =>
    Object.entries(config.domains[domain]?.mailboxes ?? {}).map(
      ([name, mailbox]) => ({
        address: mailboxAddress(name, domain),
        domain,
        people: mailbox.people
          .flatMap((person) => {
            const found = Object.hasOwn(config.people, person)
              ? config.people[person]
              : undefined

            return found === undefined ? [] : [found.email]
          })
          .sort(compare)
      })
    )
  )

  const people = Object.values(config.people)
    .map((person) => ({ email: person.email, name: person.name }))
    .sort((left, right) => compare(left.email, right.email))

  return {
    domains,
    mailboxes: mailboxes.sort((left, right) =>
      compare(left.address, right.address)
    ),
    people
  }
}
