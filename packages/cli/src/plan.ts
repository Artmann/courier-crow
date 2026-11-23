import { desiredState, planChanges } from '@mailbox/core'
import type { Change, CurrentState, DomainName, MailConfig } from '@mailbox/core'
import { Effect, Option } from 'effect'

import { Cloudflare, CloudflareError } from './cloudflare/cloudflare-client'
import {
  accessPolicyChange,
  DeployBlocked,
  domainChanges,
  existingSetupMessage,
  hasExistingSetup,
  notAZoneMessage
} from './cloudflare/cloudflare-state'
import type { CloudflareChange } from './cloudflare/cloudflare-state'
import { MailboxApi, MailboxApiError } from './mailbox-api'
import packageJson from '../package.json'

export interface DeployPlan {
  app: 'deploy' | 'unchanged'
  cloudflare: readonly CloudflareChange[]
  mail: readonly Change[]
}

const emptyState: CurrentState = { domains: [], mailboxes: [], people: [] }

function tokenMessage(domain: DomainName): string {
  return `The Cloudflare API token cannot edit Email Routing for ${domain}. Create a token with Zone > Email Routing Rules > Edit and Email Sending > Edit, and set CLOUDFLARE_API_TOKEN.`
}

export function buildPlan(
  config: MailConfig,
  options: { takeOver: boolean }
): Effect.Effect<
  DeployPlan,
  CloudflareError | DeployBlocked | MailboxApiError,
  Cloudflare | MailboxApi
> {
  return Effect.gen(function* () {
    const cloudflare = yield* Cloudflare
    const api = yield* MailboxApi

    const version = yield* api.version()
    const state = yield* api.currentState()
    const current = Option.getOrElse(state, () => emptyState)
    const desired = desiredState(config)

    const setupFor = (domain: DomainName) =>
      cloudflare.domainSetup(domain).pipe(
        Effect.mapError((error) =>
          error.kind === 'forbidden'
            ? new CloudflareError({
                kind: 'forbidden',
                message: tokenMessage(domain)
              })
            : error
        )
      )

    const changes: CloudflareChange[] = []

    for (const domain of desired.domains) {
      const setup = yield* setupFor(domain)

      if (setup.zoneId === null) {
        return yield* new DeployBlocked({ message: notAZoneMessage(domain) })
      }

      if (
        !setup.catchAllPointsToWorker &&
        !options.takeOver &&
        hasExistingSetup(setup)
      ) {
        return yield* new DeployBlocked({
          message: existingSetupMessage(setup)
        })
      }

      changes.push(...domainChanges(setup))
    }

    // Domains that left the config stop receiving mail.
    const wanted = new Set<string>(desired.domains)

    for (const domain of current.domains.filter((name) => !wanted.has(name))) {
      const setup = yield* setupFor(domain)

      if (setup.catchAllPointsToWorker) {
        changes.push({ _tag: 'RemoveCatchAll', domain })
      }
    }

    changes.push(
      ...accessPolicyChange(
        desired.people.map((person) => person.email),
        yield* cloudflare.accessPolicyEmails()
      )
    )

    return {
      app:
        Option.isNone(version) || version.value !== packageJson.version
          ? 'deploy'
          : 'unchanged',
      cloudflare: changes,
      mail: planChanges(desired, current)
    }
  })
}
