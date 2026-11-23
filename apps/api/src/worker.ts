import { D1Client } from '@effect/sql-d1'
import type {
  D1Database,
  R2Bucket,
  SendEmail
} from '@cloudflare/workers-types'
import { Layer, ManagedRuntime } from 'effect'

import { DirectoryRepository } from './database/directory-repository'
import { ReadingQueries } from './database/reading-queries'
import { SendingQueries } from './database/sending-queries'
import { ThreadRepository } from './database/thread-repository'
import { somethingWentWrongMessage } from './http-errors'
import { IdentityAccess } from './identity/access-jwt'
import { handleEmail } from './receiving/handle-email'
import type { IncomingEmail, MailRuntime } from './receiving/handle-email'
import { MailSenderCloudflare } from './sending/mail-sender'
import { RawMailStoreR2 } from './storage/raw-mail-store'
import { makeWebHandler } from './web-handler'

// The bindings and variables in wrangler.jsonc.
export interface Environment {
  ACCESS_AUDIENCE: string
  ACCESS_TEAM_DOMAIN: string
  // The static files of the web app. Cloudflare's Fetcher.
  ASSETS: { fetch: (request: Request) => Promise<Response> }
  // The authserv-id of Cloudflare's receiving servers. May be empty.
  AUTHENTICATION_HOST: string
  DATABASE: D1Database
  DEPLOY_CLIENT_ID: string
  MAIL_STORE: R2Bucket
  SEND_EMAIL: SendEmail
}

const requiredVariables = [
  'ACCESS_AUDIENCE',
  'ACCESS_TEAM_DOMAIN',
  'DEPLOY_CLIENT_ID'
] as const

function missingVariable(environment: Environment): string | null {
  for (const name of requiredVariables) {
    const value: unknown = environment[name]

    if (typeof value !== 'string' || value.trim() === '') {
      return name
    }
  }

  return null
}

// No column name transforms: the repositories read snake_case keys.
function databaseLayer(environment: Environment) {
  return D1Client.layer({ db: environment.DATABASE })
}

// Built once per isolate, on first use, never per request: the Access key
// cache lives inside the identity layer and has to survive between requests.
let webHandler: ReturnType<typeof makeWebHandler>['handler'] | undefined

function webHandlerFor(environment: Environment) {
  if (webHandler === undefined) {
    const services = Layer.mergeAll(
      DirectoryRepository.layer,
      IdentityAccess({
        audience: environment.ACCESS_AUDIENCE,
        deployClientId: environment.DEPLOY_CLIENT_ID,
        teamDomain: environment.ACCESS_TEAM_DOMAIN
      }),
      MailSenderCloudflare(environment.SEND_EMAIL),
      RawMailStoreR2(environment.MAIL_STORE),
      ReadingQueries.layer,
      SendingQueries.layer,
      ThreadRepository.layer
    ).pipe(Layer.provide(databaseLayer(environment)))

    webHandler = makeWebHandler(services).handler
  }

  return webHandler
}

// Receiving mail does not need the sign-in check, so a missing Access
// variable never makes incoming mail fail.
let mailRuntime: MailRuntime | undefined

function mailRuntimeFor(environment: Environment): MailRuntime {
  if (mailRuntime === undefined) {
    mailRuntime = ManagedRuntime.make(
      Layer.mergeAll(
        DirectoryRepository.layer,
        RawMailStoreR2(environment.MAIL_STORE),
        ThreadRepository.layer
      ).pipe(Layer.provide(databaseLayer(environment)))
    )
  }

  return mailRuntime
}

function somethingWentWrong(): Response {
  return Response.json({ message: somethingWentWrongMessage }, { status: 500 })
}

export default {
  async email(
    message: IncomingEmail,
    environment: Environment
  ): Promise<void> {
    await handleEmail(message, {
      runtime: mailRuntimeFor(environment),
      trustedAuthenticationHost:
        environment.AUTHENTICATION_HOST.trim() === ''
          ? null
          : environment.AUTHENTICATION_HOST.trim()
    })
  },

  async fetch(request: Request, environment: Environment): Promise<Response> {
    if (!new URL(request.url).pathname.startsWith('/api/')) {
      return environment.ASSETS.fetch(request)
    }

    // Never run without the sign-in check.
    const missing = missingVariable(environment)

    if (missing !== null) {
      console.error(
        `The variable ${missing} is missing or empty in wrangler.jsonc. Every request fails until it is set.`
      )

      return somethingWentWrong()
    }

    try {
      return await webHandlerFor(environment)(request)
    } catch (error) {
      console.error('Request failed', error)

      return somethingWentWrong()
    }
  }
}
