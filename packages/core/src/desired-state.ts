import { Schema } from 'effect'

import { DomainName, EmailAddress, mailboxAddress } from './addresses'
import type { MailConfig } from './config'

export interface DesiredState {
  apps: readonly {
    domain: DomainName
    name: string
    senders: readonly EmailAddress[]
    viewers: readonly EmailAddress[]
  }[]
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

// Sorted, each value once.
function sortedSet<Item extends string>(items: readonly Item[]): Item[] {
  return [...new Set(items)].sort(compare)
}

export function desiredState(config: MailConfig): DesiredState {
  const emailsOf = (keys: readonly string[]): EmailAddress[] =>
    keys.flatMap((key) => {
      const found = Object.hasOwn(config.people, key)
        ? config.people[key]
        : undefined

      return found === undefined ? [] : [found.email]
    })

  const domains = Object.keys(config.domains)
    .map((name) => decodeDomainName(name))
    .sort(compare)

  const apps = Object.entries(config.apps ?? {})
    .map(([name, app]) => ({
      domain: app.domain,
      name,
      senders: sortedSet(
        app.senders.map((sender) => mailboxAddress(sender, app.domain))
      ),
      viewers: sortedSet(emailsOf(app.viewers))
    }))
    .sort((left, right) => compare(left.name, right.name))

  const mailboxes = domains.flatMap((domain) =>
    Object.entries(config.domains[domain]?.mailboxes ?? {}).map(
      ([name, mailbox]) => ({
        address: mailboxAddress(name, domain),
        domain,
        people: emailsOf(mailbox.people).sort(compare)
      })
    )
  )

  const people = Object.values(config.people)
    .map((person) => ({ email: person.email, name: person.name }))
    .sort((left, right) => compare(left.email, right.email))

  return {
    apps,
    domains,
    mailboxes: mailboxes.sort((left, right) =>
      compare(left.address, right.address)
    ),
    people
  }
}
