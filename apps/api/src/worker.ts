import type {
  D1Database,
  R2Bucket,
  SendEmail
} from '@cloudflare/workers-types'
import { D1Client } from '@effect/sql-d1'
import { enrollmentTooLargeMessage, maxEnrollmentRequestBytes } from '@couriercrow/core'
import { Effect, Layer, ManagedRuntime } from 'effect'

import { appVersionLayer } from './app-version'
import { brandingLayer } from './branding'
import { ContactQueries } from './database/contact-queries'
import { DeliveryProblemQueries } from './database/delivery-problem-queries'
import { DirectoryRepository } from './database/directory-repository'
import { ReadingQueries } from './database/reading-queries'
import { SendingQueries } from './database/sending-queries'
import { SeriesQueries } from './database/series-queries'
import { SnippetQueries } from './database/snippet-queries'
import { ThreadRepository } from './database/thread-repository'
import { TransactionalQueries } from './database/transactional-queries'
import { handleDeliveryEvents } from './delivery/handle-delivery-events'
import type { DeliveryBatch } from './delivery/handle-delivery-events'
import { somethingWentWrongMessage } from './http-errors'
import { IdentityAccess } from './identity/access-jwt'
import { expireTransactionalBodies } from './maintenance/expire-bodies'
import { expireSeriesBodies } from './maintenance/expire-series-bodies'
import { finishEnrollments } from './maintenance/finish-enrollments'
import { finishInterruptedSaves } from './maintenance/finish-interrupted-saves'
import { sweepDeliveryProblems } from './maintenance/sweep-delivery-problems'
import { sweepOrphanParties } from './maintenance/sweep-orphan-parties'
import { sweepSeriesOrphans } from './maintenance/sweep-series-orphans'
import { sweepAbandonedUploads } from './maintenance/sweep-uploads'
import { handleEmail } from './receiving/handle-email'
import type { IncomingEmail, MailServices } from './receiving/handle-email'
import { MailSenderCloudflare } from './sending/mail-sender'
import { sendDueSteps } from './series/send-due-steps'
import { SeriesSender } from './series/series-sender'
import {
  failurePage,
  isUnsubscribePath,
  methodNotAllowed,
  notFoundPage,
  unsubscribePage,
  unsubscribeTokenOf
} from './series/unsubscribe'
import { RawMailStoreR2 } from './storage/raw-mail-store'
import { makeWebHandler } from './web-handler'
import type { ApiServices } from './web-handler'

// The bindings and variables in wrangler.jsonc.
export interface Environment {
  ACCESS_AUDIENCE: string
  ACCESS_TEAM_DOMAIN: string
  // app.hostname, for the unsubscribe links in series mail. The deploy
  // command fills it in. Empty or absent: series are not sent.
  APP_HOSTNAME?: string
  // The build id from the bundle's version.json. Empty or absent: "dev".
  APP_VERSION?: string
  // The static files of the web app. Cloudflare's Fetcher.
  ASSETS: { fetch: (request: Request) => Promise<Response> }
  // The authserv-id of Cloudflare's receiving servers. May be empty or absent.
  AUTHENTICATION_HOST?: string
  // app.branding, filled in by deploy. Empty or absent: Courier Crow and the
  // web app's own accent.
  BRANDING_ACCENT_COLOR?: string
  BRANDING_NAME?: string
  DATABASE: D1Database
  DEPLOY_CLIENT_ID: string
  MAIL_STORE: R2Bucket
  // The Worker secret set with `crow set-secret RESEND_API_KEY`. Absent:
  // series are refused and nothing is sent through Resend.
  RESEND_API_KEY?: string
  SEND_EMAIL: SendEmail
}

// What the daily maintenance run needs.
export type MaintenanceServices =
  | Effect.Services<ReturnType<typeof expireSeriesBodies>>
  | Effect.Services<ReturnType<typeof expireTransactionalBodies>>
  | Effect.Services<ReturnType<typeof finishInterruptedSaves>>
  | Effect.Services<ReturnType<typeof sweepAbandonedUploads>>
  | Effect.Services<ReturnType<typeof sweepDeliveryProblems>>
  | Effect.Services<ReturnType<typeof sweepOrphanParties>>

// What the run every 5 minutes needs.
export type SeriesRunServices = Effect.Services<ReturnType<typeof sendDueSteps>>

// What the Worker is made of. Tests pass their own.
export interface WorkerLayers {
  mail: (environment: Environment) => Layer.Layer<DeliveryProblemQueries | MailServices, unknown>
  maintenance: (
    environment: Environment
  ) => Layer.Layer<MaintenanceServices, unknown>
  series: (environment: Environment) => Layer.Layer<SeriesRunServices, unknown>
  web: (environment: Environment) => Layer.Layer<ApiServices, unknown>
}

// The Cron Triggers in wrangler.jsonc.
export const dailyCron = '0 3 * * *'
export const seriesCron = '*/5 * * * *'

// Resend's default limit is a few requests a second.
const pauseBetweenSeriesSends = '600 millis'

interface ScheduledJob {
  name: string
  run: () => Promise<void>
}

// The part of Cloudflare's ScheduledController that is used here.
export interface ScheduledEvent {
  cron: string
  scheduledTime: number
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

export const productionLayers: WorkerLayers = {
  mail: (environment) =>
    Layer.mergeAll(
      DeliveryProblemQueries.layer,
      DirectoryRepository.layer,
      RawMailStoreR2(environment.MAIL_STORE),
      SeriesQueries.layer,
      ThreadRepository.layer
    ).pipe(Layer.provide(databaseLayer(environment))),

  maintenance: (environment) =>
    Layer.mergeAll(
      ContactQueries.layer,
      DeliveryProblemQueries.layer,
      RawMailStoreR2(environment.MAIL_STORE),
      SendingQueries.layer,
      SeriesQueries.layer,
      ThreadRepository.layer,
      TransactionalQueries.layer
    ).pipe(Layer.provide(databaseLayer(environment))),

  series: (environment) =>
    Layer.mergeAll(
      RawMailStoreR2(environment.MAIL_STORE),
      SeriesQueries.layer,
      SeriesSender.fromKey(environment.RESEND_API_KEY)
    ).pipe(Layer.provide(databaseLayer(environment))),

  web: (environment) =>
    Layer.mergeAll(
      ContactQueries.layer,
      DeliveryProblemQueries.layer,
      DirectoryRepository.layer,
      IdentityAccess({
        audience: environment.ACCESS_AUDIENCE,
        deployClientId: environment.DEPLOY_CLIENT_ID,
        teamDomain: environment.ACCESS_TEAM_DOMAIN
      }).pipe(Layer.provide(DirectoryRepository.layer)),
      MailSenderCloudflare(environment.SEND_EMAIL),
      RawMailStoreR2(environment.MAIL_STORE),
      ReadingQueries.layer,
      SendingQueries.layer,
      SeriesQueries.layer,
      SeriesSender.fromKey(environment.RESEND_API_KEY),
      SnippetQueries.layer,
      ThreadRepository.layer,
      TransactionalQueries.layer
    ).pipe(Layer.provide(databaseLayer(environment)))
}

const crossSiteMessage = 'This request came from another site and was refused.'

const notFoundMessage =
  'This address does not exist. Check the path and try again.'

function somethingWentWrong(): Response {
  return Response.json({ message: somethingWentWrongMessage }, { status: 500 })
}

// The request with its body read, or null when the body is larger than the
// limit: by its Content-Length, or once that many bytes have arrived.
async function withLimitedBody(request: Request, limit: number): Promise<Request | null> {
  const announced = Number(request.headers.get('content-length') ?? '0')

  if (announced > limit) {
    return null
  }

  if (request.body === null) {
    return request
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    for (;;) {
      const { done, value } = await reader.read()

      if (done) {
        break
      }

      total += value.byteLength

      if (total > limit) {
        await reader.cancel().catch(() => undefined)

        return null
      }

      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const body = new Uint8Array(total)
  let offset = 0

  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }

  return new Request(request, { body })
}

// Only these paths run the API. Anything else, "/API/x" or "//api/x" too,
// goes to the assets and never reaches a handler.
function isApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/')
}

// The jobs of one scheduled run do not depend on each other: one that fails
// is logged and the next still runs. The run fails at the end if any job did.
// The runtime is disposed when they are done.
async function runJobs(
  event: ScheduledEvent,
  runtime: { dispose: () => Promise<void> },
  jobs: readonly ScheduledJob[]
): Promise<void> {
  const failures: unknown[] = []

  try {
    for (const job of jobs) {
      try {
        await job.run()
      } catch (error) {
        console.error(`The scheduled run (${event.cron}) failed to ${job.name}`, error)
        failures.push(error)
      }
    }
  } finally {
    await runtime.dispose().catch(() => undefined)
  }

  if (failures.length > 0) {
    throw new AggregateError(failures, `The scheduled run (${event.cron}) failed.`)
  }
}

// Builds the Worker. The web handler and the mail runtime are built once per
// isolate, on first use, never per request: the Access key cache lives inside
// the identity layer and has to survive between requests. A build that fails
// is forgotten, so the next request tries again.
export function createWorker(layers: WorkerLayers) {
  type MailRuntime = ManagedRuntime.ManagedRuntime<
    DeliveryProblemQueries | MailServices,
    unknown
  >

  let mailRuntime: Promise<MailRuntime> | undefined
  let webHandler: ReturnType<typeof makeWebHandler> | undefined

  // Builds the runtime and runs a no-op through it, so the layers are built
  // now and a failure to build shows here, not inside the first message.
  async function buildMailRuntime(
    environment: Environment
  ): Promise<MailRuntime> {
    const runtime = ManagedRuntime.make(layers.mail(environment))

    try {
      await runtime.runPromise(Effect.void)
    } catch (error) {
      runtime.dispose().catch(() => undefined)

      throw error
    }

    return runtime
  }

  // The mail runtime, built on first use. Only a failed build is forgotten,
  // so the next message builds again. A failure while handling a message
  // keeps the runtime.
  async function useMailRuntime(environment: Environment): Promise<MailRuntime> {
    const building = (mailRuntime ??= buildMailRuntime(environment))

    try {
      return await building
    } catch (error) {
      if (mailRuntime === building) {
        mailRuntime = undefined
      }

      throw error
    }
  }

  // The public unsubscribe page. It runs on the mail runtime, never through
  // the API and its sign-in check.
  async function unsubscribe(request: Request, environment: Environment): Promise<Response> {
    const token = unsubscribeTokenOf(new URL(request.url).pathname)

    if (token === null) {
      return notFoundPage()
    }

    if (request.method !== 'GET' && request.method !== 'POST') {
      return methodNotAllowed()
    }

    try {
      const runtime = await useMailRuntime(environment)

      return await runtime.runPromise(unsubscribePage(request.method, token))
    } catch (error) {
      console.error('The unsubscribe page failed', error)

      return failurePage()
    }
  }

  return {
    async email(
      message: IncomingEmail,
      environment: Environment
    ): Promise<void> {
      let runtime: MailRuntime

      try {
        runtime = await useMailRuntime(environment)
      } catch (error) {
        // handleEmail logs its own failures. This is the one it cannot see.
        console.error('Could not build the mail services', error)

        throw error
      }

      const host = (environment.AUTHENTICATION_HOST ?? '').trim()

      await handleEmail(message, {
        runtime,
        trustedAuthenticationHost: host === '' ? null : host
      })
    },

    // Cloudflare's delivery events, from the queue deploy connects. When the
    // services cannot be built this fails, and Cloudflare sends the batch
    // again.
    async queue(batch: DeliveryBatch, environment: Environment): Promise<void> {
      await handleDeliveryEvents(batch, await useMailRuntime(environment))
    },

    // The Cron Triggers in wrangler.jsonc: every 5 minutes the due series
    // mail goes out; once a day the maintenance jobs run. The runtime lives
    // for one run only. A failure is logged and thrown, so the run shows as
    // failed in Cloudflare.
    async scheduled(
      event: ScheduledEvent,
      environment: Environment
    ): Promise<void> {
      if (event.cron === seriesCron) {
        const hostname = (environment.APP_HOSTNAME ?? '').trim()

        if (hostname === '') {
          console.error(
            'The variable APP_HOSTNAME is missing or empty in wrangler.jsonc. Series are not sent until it is set.'
          )

          throw new Error('APP_HOSTNAME is missing.')
        }

        const runtime = ManagedRuntime.make(layers.series(environment))

        await runJobs(event, runtime, [
          {
            name: 'send the due series mail',
            run: async () => {
              const counts = await runtime.runPromise(
                sendDueSteps({ hostname, pauseBetweenSends: pauseBetweenSeriesSends })
              )

              console.log(
                `Series: ${counts.sent} sent, ${counts.postponed} tried again later, ${counts.failed} failed, ${counts.skipped} skipped.`
              )
            }
          }
        ])

        return
      }

      const runtime = ManagedRuntime.make(layers.maintenance(environment))

      await runJobs(event, runtime, [
        {
          name: 'sweep abandoned uploads',
          run: async () => {
            const swept = await runtime.runPromise(sweepAbandonedUploads())

            console.log(`Deleted ${swept.deletedUploads} abandoned uploads.`)
          }
        },
        {
          name: 'expire the bodies of mail sent by apps',
          run: async () => {
            const expired = await runtime.runPromise(expireTransactionalBodies())

            console.log(
              `Deleted the stored bodies of ${expired.expiredBodies} messages sent by apps.`
            )
          }
        },
        {
          name: 'expire the bodies of ended series enrolments',
          run: async () => {
            const expired = await runtime.runPromise(expireSeriesBodies())

            console.log(
              `Deleted the stored bodies of ${expired.expiredEnrollments} series enrolments.`
            )
          }
        },
        {
          name: 'remove what unsaved series enrolments left behind',
          run: async () => {
            const swept = await runtime.runPromise(sweepSeriesOrphans())

            console.log(
              `Removed ${swept.steps} left-over series steps and ${swept.bodies} stored files.`
            )
          }
        },
        {
          name: 'finish series enrolments with no step left',
          run: async () => {
            const done = await runtime.runPromise(finishEnrollments())

            console.log(`Finished ${done.finished} series enrolments that had no step left.`)
          }
        },
        {
          name: 'remove the contact rows of mail that was never saved',
          run: async () => {
            const swept = await runtime.runPromise(sweepOrphanParties())

            console.log(`Removed ${swept.removedParties} contact rows of mail that was never saved.`)
          }
        },
        {
          name: 'finish the saves of mail that stopped halfway',
          run: async () => {
            const finished = await runtime.runPromise(finishInterruptedSaves())

            console.log(
              `Finished the saves of ${finished.finishedSaves} messages that stopped halfway. ${finished.failedSaves} failed and are tried again tomorrow.`
            )
          }
        },
        {
          name: 'remove delivery problems without a message',
          run: async () => {
            const swept = await runtime.runPromise(sweepDeliveryProblems())

            console.log(`Removed ${swept.removedProblems} delivery problems without a message.`)
          }
        }
      ])
    },

    async fetch(request: Request, environment: Environment): Promise<Response> {
      const { pathname } = new URL(request.url)

      // Recipients of series mail are not signed in, and mail clients post
      // the one-click unsubscribe from elsewhere. So this path, and only
      // this one, skips the sign-in and the cross-site check below. It takes
      // a token and nothing else.
      if (isUnsubscribePath(pathname)) {
        return unsubscribe(request, environment)
      }

      if (!isApiPath(pathname)) {
        return environment.ASSETS.fetch(request)
      }

      // A page on another site, or on another subdomain of ours (same-site),
      // can make a signed-in browser send a request here. Browsers say so in
      // Sec-Fetch-Site. GET and HEAD only read and pass; every other method is
      // refused. The CLI sends no such header.
      if (
        request.method !== 'GET' &&
        request.method !== 'HEAD' &&
        ['cross-site', 'same-site'].includes(request.headers.get('sec-fetch-site') ?? '')
      ) {
        return Response.json({ message: crossSiteMessage }, { status: 403 })
      }

      // An enrolment can be large; one past the limit is refused before
      // anything parses it.
      if (request.method === 'POST' && pathname === '/api/series/enrollments') {
        const limited = await withLimitedBody(request, maxEnrollmentRequestBytes)

        if (limited === null) {
          return Response.json({ message: enrollmentTooLargeMessage }, { status: 413 })
        }

        request = limited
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
        webHandler ??= makeWebHandler(
          Layer.mergeAll(
            layers.web(environment),
            appVersionLayer(environment.APP_VERSION),
            brandingLayer(environment.BRANDING_NAME, environment.BRANDING_ACCENT_COLOR)
          )
        )

        const response = await webHandler.handler(request)

        // The router answers an unknown path with an empty 404.
        if (
          response.status === 404 &&
          response.headers.get('content-type') === null
        ) {
          return Response.json({ message: notFoundMessage }, { status: 404 })
        }

        return response
      } catch (error) {
        console.error('Request failed', error)

        const failed = webHandler

        webHandler = undefined
        failed?.dispose().catch(() => undefined)

        return somethingWentWrong()
      }
    }
  }
}

export default createWorker(productionLayers)
