import type { DomainName, EmailAddress } from '@mailbox/core'
import { Context, Effect, Layer, Schema } from 'effect'

import type { DomainSetup } from './cloudflare-state'

// forbidden: the token is valid but lacks a permission (HTTP 403).
// unauthorized: Cloudflare does not accept the token at all (HTTP 401 or an
// invalid-token error code).
export class CloudflareError extends Schema.TaggedError<CloudflareError>()(
  'CloudflareError',
  {
    kind: Schema.Literals(['forbidden', 'notFound', 'other', 'unauthorized']),
    message: Schema.String
  }
) {}

interface CloudflareShape {
  // Empty when the Access application does not exist yet.
  accessPolicyEmails: () => Effect.Effect<
    readonly EmailAddress[],
    CloudflareError
  >
  domainSetup: (
    domain: DomainName
  ) => Effect.Effect<DomainSetup, CloudflareError>
}

export class Cloudflare extends Context.Service<Cloudflare, CloudflareShape>()(
  'Cloudflare'
) {}

// The name of the Worker that deploy creates.
export const workerName = 'mailbox'

export interface CloudflareFakeOptions {
  // Fails only accessPolicyEmails.
  accessFailure?: CloudflareError
  accessPolicyEmails?: readonly EmailAddress[]
  domains?: Readonly<Record<string, Partial<Omit<DomainSetup, 'domain'>>>>
  // Fails every call.
  failure?: CloudflareError
}

// A zone that exists and has nothing set up, unless the options say otherwise.
export function CloudflareFake(
  options: CloudflareFakeOptions = {}
): Layer.Layer<Cloudflare> {
  return Layer.succeed(
    Cloudflare,
    Cloudflare.of({
      accessPolicyEmails: () => {
        const failure = options.failure ?? options.accessFailure

        return failure === undefined
          ? Effect.succeed(options.accessPolicyEmails ?? [])
          : Effect.fail(failure)
      },

      domainSetup: (domain) =>
        options.failure === undefined
          ? Effect.succeed({
              catchAllPointsToWorker: false,
              domain,
              foreignMxHosts: [],
              foreignRoutingRuleCount: 0,
              routingEnabled: false,
              sendingOnboarded: false,
              zoneId: 'zone-1',
              ...options.domains?.[domain]
            })
          : Effect.fail(options.failure)
    })
  )
}
