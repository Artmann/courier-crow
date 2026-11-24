import type { Change, MailConfig } from '@mailbox/core'

import type { CloudflareChange } from './cloudflare/cloudflare-state'
import type { AppResource, DeployPlan } from './plan'
import { printable } from './printable'

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1)
}

function cloudflareLine(change: CloudflareChange): string[] {
  if (change._tag === 'RemoveRoutingRules') {
    return change.rules.map((rule) => `- remove routing rule: ${rule.description}`)
  }

  const line = singleLine(change)

  return line === undefined ? [] : [line]
}

function singleLine(change: CloudflareChange): string | undefined {
  switch (change._tag) {
    case 'EnableRouting':
      return '+ enable Email Routing'
    case 'OnboardSending':
      return '+ set up sending'
    case 'RemoveCatchAll':
      return `- stop receiving mail for ${change.domain}`
    case 'RemoveRoutingRules':
      return undefined
    case 'ReplaceMxRecords':
      return `- replace MX records pointing to ${change.records.map((record) => record.host).join(', ')}`
    case 'SetCatchAll':
      return '+ route all mail to the mailbox app'
    case 'UpdateAccessApplication':
    case 'UpdateAccessPolicy':
      return undefined
  }
}

// The changes that belong to the app's Access setup, not to a domain.
function isAccessChange(
  change: CloudflareChange
): change is Extract<
  CloudflareChange,
  { _tag: 'UpdateAccessApplication' | 'UpdateAccessPolicy' }
> {
  return (
    change._tag === 'UpdateAccessApplication' ||
    change._tag === 'UpdateAccessPolicy'
  )
}

function resourceLine(resource: AppResource): string {
  const nouns = {
    AccessApplication: 'Access application for',
    Bucket: 'bucket',
    Database: 'database',
    Worker: 'Worker'
  }
  const what = `${nouns[resource._tag]} ${resource.name}`
  const verb = { create: '+ create', replace: '~ replace existing', use: '~ use existing' }

  return `${verb[resource.state]} ${what}`
}

// The domain a mail change belongs to, or undefined for the People section.
function mailDomain(change: Change): string | undefined {
  switch (change._tag) {
    case 'AddDomain':
    case 'AddMailbox':
    case 'RemoveDomain':
      return change.domain
    case 'ArchiveMailbox':
    case 'RestoreMailbox':
      return domainOf(change.address)
    case 'GrantAccess':
    case 'RevokeAccess':
      return domainOf(change.mailbox)
    case 'AddPerson':
    case 'RemovePerson':
    case 'RenamePerson':
      return undefined
  }
}

function mailLine(
  change: Change,
  currentPeople: DeployPlan['currentPeople']
): string {
  switch (change._tag) {
    case 'AddDomain':
      return '+ add domain'
    case 'AddMailbox':
      return `+ add mailbox ${change.address}`
    case 'AddPerson':
      return `+ add ${change.name} <${change.email}>`
    case 'ArchiveMailbox':
      return `- archive mailbox ${change.address} (mail is kept)`
    case 'GrantAccess':
      return `+ give ${change.person} access to ${change.mailbox}`
    case 'RemoveDomain':
      return '- remove domain'
    case 'RemovePerson': {
      const name = currentPeople.find(
        (person) => person.email === change.email
      )?.name

      return name === undefined
        ? `- remove ${change.email}`
        : `- remove ${name} <${change.email}>`
    }
    case 'RenamePerson':
      return `~ rename ${change.email} to ${change.name}`
    case 'RestoreMailbox':
      return `~ restore mailbox ${change.address}`
    case 'RevokeAccess':
      return `- remove ${change.person}'s access to ${change.mailbox}`
  }
}

function section(title: string, lines: readonly string[]): string[] {
  return lines.length === 0
    ? []
    : [
        [title, ...lines.map((line) => `  ${line}`)]
          .map((line) => printable(line))
          .join('\n')
      ]
}

export function renderPlan(plan: DeployPlan, config: MailConfig): string {
  const domainLines = new Map<string, string[]>()

  const addLine = (domain: string, line: string): void => {
    domainLines.set(domain, [...(domainLines.get(domain) ?? []), line])
  }

  for (const change of plan.cloudflare) {
    if (!isAccessChange(change)) {
      for (const line of cloudflareLine(change)) {
        addLine(change.domain, line)
      }
    }
  }

  const peopleLines: string[] = []

  for (const change of plan.mail) {
    const domain = mailDomain(change)

    if (domain === undefined) {
      peopleLines.push(mailLine(change, plan.currentPeople))
    } else {
      addLine(domain, mailLine(change, plan.currentPeople))
    }
  }

  const accessLines = plan.cloudflare.flatMap((change) =>
    change._tag === 'UpdateAccessPolicy'
      ? [
          ...change.add.map((email) => `+ allow ${email}`),
          ...change.remove.map((email) => `- stop allowing ${email}`)
        ]
      : change._tag === 'UpdateAccessApplication'
        ? ['~ update Access application settings']
        : []
  )

  const sections = [
    ...section(
      'App',
      plan.app === 'deploy'
        ? [
            ...plan.resources.map(resourceLine),
            `+ deploy mailbox app to ${config.app.hostname}`
          ]
        : []
    ),
    ...[...domainLines.keys()]
      .sort(compare)
      .flatMap((domain) => section(domain, domainLines.get(domain) ?? [])),
    ...section('People', peopleLines),
    ...section('Access to the app', accessLines)
  ]

  return sections.length === 0
    ? 'No changes. Everything matches mail.config.ts.'
    : sections.join('\n\n')
}
