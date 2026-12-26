import type { DomainName, EmailAddress } from '@couriercrow/core'
import { Schema } from 'effect'

import { printable } from '../printable'
import type { MxRecord, RoutingRule } from './cloudflare-client'

export interface DomainSetup {
  catchAllPointsToWorker: boolean
  domain: DomainName
  foreignMxHosts: readonly string[]
  foreignRoutingRuleCount: number
  routingEnabled: boolean
  sendingOnboarded: boolean
  zoneId: string | null
}

export type CloudflareChange =
  | { _tag: 'EnableRouting'; domain: DomainName }
  | { _tag: 'OnboardSending'; domain: DomainName }
  | { _tag: 'RemoveCatchAll'; domain: DomainName }
  // Only with --take-over: other Email Routing rules and MX records that
  // were there before Courier Crow.
  | { _tag: 'RemoveRoutingRules'; domain: DomainName; rules: readonly RoutingRule[] }
  | { _tag: 'ReplaceMxRecords'; domain: DomainName; records: readonly MxRecord[] }
  | { _tag: 'SetCatchAll'; domain: DomainName }
  // The Access application exists but its session cookie is SameSite=None
  // or has no value. sameSiteCookie is the value now.
  | {
      _tag: 'UpdateAccessApplication'
      applicationId: string
      sameSiteCookie: string | null
    }
  | {
      _tag: 'UpdateAccessPolicy'
      add: readonly EmailAddress[]
      remove: readonly EmailAddress[]
    }
  // An app has series: <hostname>/u/* gets its own Access application with a
  // bypass policy. applicationId is set when the application is there but
  // its policy is missing.
  | { _tag: 'OpenUnsubscribePage'; applicationId: string | null; hostname: string }
  // No app has series any more: the application goes.
  | { _tag: 'CloseUnsubscribePage'; applicationId: string; hostname: string }
  // The unsubscribe page is open to everyone, but its application covers
  // more than <hostname>/u/* (coverage says what): the bypass policy goes,
  // and deploy fails.
  | {
      _tag: 'RemoveUnsubscribeBypass'
      applicationId: string
      coverage: string
      hostname: string
      policyId: string
    }
  // Creates the queue for delivery problems when it is not there, and makes
  // the Worker read it.
  | { _tag: 'ConnectDeliveryQueue' }
  | { _tag: 'SubscribeDelivery'; domain: DomainName }
  // The domain left the config.
  | { _tag: 'UnsubscribeDelivery'; domain: string; subscriptionId: string }

export class DeployBlocked extends Schema.TaggedError<DeployBlocked>()(
  'DeployBlocked',
  { message: Schema.String }
) {}

export function notAZoneMessage(domain: DomainName): string {
  return `${domain} is not a zone in this Cloudflare account. Add the domain to Cloudflare and point its nameservers there, then run deploy again.`
}

export function existingSetupMessage(setup: DomainSetup): string {
  const parts: string[] = []
  const consequences: string[] = []

  if (setup.foreignMxHosts.length > 0) {
    parts.push(
      `MX records pointing to ${setup.foreignMxHosts.map(printable).join(', ')}`
    )
    consequences.push('move incoming mail to Courier Crow')
  }

  if (setup.foreignRoutingRuleCount > 0) {
    const noun = setup.foreignRoutingRuleCount === 1 ? 'rule' : 'rules'

    parts.push(`${setup.foreignRoutingRuleCount} Email Routing ${noun}`)
    consequences.push(
      `replace ${setup.foreignRoutingRuleCount === 1 ? 'that rule' : 'those rules'}`
    )
  }

  return `${setup.domain} already has ${parts.join(' and ')}. Deploying would ${consequences.join(' and ')}. Run deploy with --take-over to continue.`
}

export function hasExistingSetup(setup: DomainSetup): boolean {
  return setup.foreignMxHosts.length > 0 || setup.foreignRoutingRuleCount > 0
}

// What has to change for a domain that the config lists.
// The other mail setup that --take-over replaces, with the ids of exactly the
// records and rules the person sees in the plan.
export interface Foreign {
  mxRecords: readonly MxRecord[]
  rules: readonly RoutingRule[]
}

// Receiving comes first (routing, then the catch-all), sending last: a
// sending domain that cannot be onboarded must not stop mail from arriving.
export function domainChanges(
  setup: DomainSetup,
  foreign: Foreign = { mxRecords: [], rules: [] }
): readonly CloudflareChange[] {
  return [
    ...(foreign.mxRecords.length > 0
      ? [
          {
            _tag: 'ReplaceMxRecords' as const,
            domain: setup.domain,
            records: foreign.mxRecords
          }
        ]
      : []),
    ...(foreign.rules.length > 0
      ? [
          {
            _tag: 'RemoveRoutingRules' as const,
            domain: setup.domain,
            rules: foreign.rules
          }
        ]
      : []),
    ...(setup.routingEnabled
      ? []
      : [{ _tag: 'EnableRouting' as const, domain: setup.domain }]),
    ...(setup.catchAllPointsToWorker
      ? []
      : [{ _tag: 'SetCatchAll' as const, domain: setup.domain }]),
    ...(setup.sendingOnboarded
      ? []
      : [{ _tag: 'OnboardSending' as const, domain: setup.domain }])
  ]
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export function accessPolicyChange(
  wanted: readonly EmailAddress[],
  current: readonly EmailAddress[]
): readonly CloudflareChange[] {
  const wantedSet = new Set<string>(wanted)
  const currentSet = new Set<string>(current)
  const add = wanted.filter((email) => !currentSet.has(email)).sort(compare)
  const remove = current.filter((email) => !wantedSet.has(email)).sort(compare)

  return add.length === 0 && remove.length === 0
    ? []
    : [{ _tag: 'UpdateAccessPolicy', add, remove }]
}
