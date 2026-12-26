import type { Change, MailConfig } from '@couriercrow/core'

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
      return '+ route all mail to the Courier Crow app'
    case 'SubscribeDelivery':
      return '+ report delivery problems'
    case 'UnsubscribeDelivery':
      return `- stop reporting delivery problems for ${change.domain}`
    case 'CloseUnsubscribePage':
    case 'ConnectDeliveryQueue':
    case 'OpenUnsubscribePage':
    case 'RemoveUnsubscribeBypass':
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
  {
    _tag:
      | 'CloseUnsubscribePage'
      | 'OpenUnsubscribePage'
      | 'RemoveUnsubscribeBypass'
      | 'UpdateAccessApplication'
      | 'UpdateAccessPolicy'
  }
> {
  return (
    change._tag === 'CloseUnsubscribePage' ||
    change._tag === 'OpenUnsubscribePage' ||
    change._tag === 'RemoveUnsubscribeBypass' ||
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

type AppChange = Extract<
  Change,
  {
    _tag:
      | 'AddApp'
      | 'RemoveApp'
      | 'SetAppClient'
      | 'SetAppSenders'
      | 'SetAppSeries'
      | 'SetAppViewers'
  }
>

function isAppChange(change: Change): change is AppChange {
  return (
    change._tag === 'AddApp' ||
    change._tag === 'RemoveApp' ||
    change._tag === 'SetAppClient' ||
    change._tag === 'SetAppSenders' ||
    change._tag === 'SetAppSeries' ||
    change._tag === 'SetAppViewers'
  )
}

const providerNames = { resend: 'Resend' } as const

// The line of the series provider, at the top of the Apps section.
function providerLines(plan: DeployPlan): string[] {
  return plan.mail.flatMap((change) =>
    change._tag !== 'SetSeriesProvider'
      ? []
      : change.provider === null
        ? ['- stop sending series (no provider is set up)']
        : [`+ send series through ${providerNames[change.provider]}`]
  )
}

// The lines of the Apps section, app by app. A new app is one line with its
// senders; its own sender and viewer changes are part of that line. An app on
// a domain whose sending is not set up gets a note.
function appLines(plan: DeployPlan, config: MailConfig): string[] {
  const changes = plan.mail.filter(isAppChange)
  // An app that is there already and gets AddApp moves to another domain.
  const moved = new Set(plan.movedApps ?? [])
  const added = new Set(
    changes.flatMap((change) =>
      change._tag === 'AddApp' && !moved.has(change.name) ? [change.name] : []
    )
  )
  const withoutSending = new Set<string>(
    plan.cloudflare.flatMap((change) =>
      change._tag === 'OnboardSending' ? [change.domain] : []
    )
  )
  const configured = Object.entries(config.apps ?? {})
  const unused = plan.unusedAppTokens ?? []
  const movedHostname = plan.appsMovedHostname ?? []
  const names = [
    ...new Set([
      ...plan.appsWithoutCredentials,
      ...movedHostname,
      ...changes.map((change) => change.name),
      ...unused.map((token) => token.app),
      ...configured
        .filter(([, app]) => withoutSending.has(app.domain))
        .map(([name]) => name)
    ])
  ].sort(compare)

  return names.flatMap((name) => {
    const domain = configured.find(([candidate]) => candidate === name)?.[1].domain

    return [
      ...(plan.appsWithoutCredentials.includes(name)
        ? [`~ create new credentials for ${name} (the last deploy did not finish)`]
        : []),
      ...(movedHostname.includes(name)
        ? [`~ give ${name} new credentials (the app moved to ${config.app.hostname})`]
        : []),
      ...(unused.some((token) => token.app === name)
        ? [`- delete unused credentials of ${name}`]
        : []),
      ...changeLines(
        changes.filter((change) => change.name === name),
        added
      ),
      ...(domain !== undefined && withoutSending.has(domain)
        ? [
            `! sending is not set up for ${domain} yet; ${name} cannot send until it is`
          ]
        : [])
    ]
  })
}

function changeLines(
  changes: readonly AppChange[],
  added: ReadonlySet<string>
): string[] {
  return changes.flatMap((change) => {
    switch (change._tag) {
      case 'AddApp': {
        if (!added.has(change.name)) {
          return [`~ move ${change.name} to ${change.domain}`]
        }

        const senders = changes.find(
          (other) => other._tag === 'SetAppSenders' && other.name === change.name
        )

        return [
          senders?._tag === 'SetAppSenders'
            ? `+ add app ${change.name} (sends as ${senders.senders.join(', ')})`
            : `+ add app ${change.name}`
        ]
      }
      case 'RemoveApp':
        return [`- remove app ${change.name} (its log is kept)`]
      case 'SetAppClient':
        return []
      case 'SetAppSenders':
        return added.has(change.name) ? [] : [`~ change senders of ${change.name}`]
      case 'SetAppSeries':
        return change.series === null
          ? [`- stop series of ${change.name} (enrolments left stop sending)`]
          : [
              `${added.has(change.name) ? '+' : '~'} ${change.name} sends series from ${change.series.from}, with "${change.series.postalAddress}" in the footer`
            ]
      case 'SetAppViewers':
        return added.has(change.name) ? [] : [`~ change viewers of ${change.name}`]
    }
  })
}

type MailChange = Exclude<Change, AppChange | { _tag: 'SetSeriesProvider' }>

// The domain a mail change belongs to, or undefined for the People section.
function mailDomain(change: MailChange): string | undefined {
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
  change: MailChange,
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
    if (change._tag !== 'ConnectDeliveryQueue' && !isAccessChange(change)) {
      for (const line of cloudflareLine(change)) {
        addLine(change.domain, line)
      }
    }
  }

  for (const address of plan.purgingMailboxes ?? []) {
    addLine(
      domainOf(address),
      `! ${address} is being purged. Run bunx couriercrow purge ${address} again to finish.`
    )
  }

  const peopleLines: string[] = []

  for (const change of plan.mail) {
    if (isAppChange(change) || change._tag === 'SetSeriesProvider') {
      continue
    }

    const domain = mailDomain(change)

    if (domain === undefined) {
      peopleLines.push(mailLine(change, plan.currentPeople))
    } else {
      addLine(domain, mailLine(change, plan.currentPeople))
    }
  }

  const accessLines = plan.cloudflare.flatMap((change): string[] => {
    switch (change._tag) {
      case 'CloseUnsubscribePage':
        return [`- close the unsubscribe page at ${change.hostname}/u/`]
      case 'OpenUnsubscribePage':
        return [`+ open the unsubscribe page at ${change.hostname}/u/ to everyone`]
      // The coverage comes from Cloudflare, so it is made printable.
      case 'RemoveUnsubscribeBypass':
        return [
          `- remove the open-to-everyone rule of the unsubscribe page at ${change.hostname}/u/ (its application covers ${printable(change.coverage)})`
        ]
      case 'UpdateAccessApplication':
        return [
          `~ set the Access sign-in cookie to SameSite=Lax (now ${
            change.sameSiteCookie === null || change.sameSiteCookie === ''
              ? 'not set'
              : change.sameSiteCookie
          })`
        ]
      case 'UpdateAccessPolicy':
        return [
          ...change.add.map((email) => `+ allow ${email}`),
          ...change.remove.map((email) => `- stop allowing ${email}`)
        ]
      default:
        return []
    }
  })

  // What Courier Crow made for the hostname it moves from. The names come from
  // Cloudflare, so they are made printable.
  for (const application of plan.movesFrom?.applications ?? []) {
    accessLines.push(`- remove the Access application of ${printable(application.hostname)}`)
  }

  for (const token of [...(plan.movesFrom?.tokens ?? [])].sort((first, second) =>
    compare(first.name, second.name)
  )) {
    accessLines.push(`- delete the service token ${printable(token.name)}`)
  }

  if (plan.keepUnsubscribePageUntil !== undefined) {
    accessLines.push(
      `~ keep the unsubscribe page open until ${plan.keepUnsubscribePageUntil.slice(0, 10)} (mail already sent links to it)`
    )
  }

  const sections = [
    ...section('App', [
      ...(plan.app === 'deploy'
        ? [
            ...plan.resources.map(resourceLine),
            `+ deploy the Courier Crow app to ${config.app.hostname}`,
            ...(plan.authenticationHost === undefined
              ? []
              : [authenticationHostLine(plan.authenticationHost.to)])
          ]
        : []),
      ...(plan.cloudflare.some((change) => change._tag === 'ConnectDeliveryQueue')
        ? ['+ read delivery problems from a queue']
        : [])
    ]),
    ...[...domainLines.keys()]
      .sort(compare)
      .flatMap((domain) => section(domain, domainLines.get(domain) ?? [])),
    ...section('People', peopleLines),
    ...section('Apps', [
      ...providerLines(plan),
      ...(plan.movesFrom === undefined || plan.movesFrom.isFinishing
        ? []
        : [`~ apps get new credentials (the app moves to ${config.app.hostname})`]),
      ...appLines(plan, config)
    ]),
    ...section('Access to the app', accessLines)
  ]

  return [
    ...(sections.length === 0 ? ['No changes. Everything matches mail.config.ts.'] : sections),
    ...(plan.deliveryProblemsNote === undefined ? [] : [`! ${plan.deliveryProblemsNote}`])
  ].join('\n\n')
}

function authenticationHostLine(to: string | null): string {
  return to === null
    ? '~ stop reading SPF, DKIM and DMARC: app.authenticationHost is not set, so every message shows Not checked'
    : `~ read SPF, DKIM and DMARC from the Authentication-Results header of ${printable(to)}`
}
