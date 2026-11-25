// Sends mail through a Courier Crow deployment, as an app declared in
// mail.config.ts. Plain fetch and Web APIs only, so it runs in Node, Bun,
// Workers and edge runtimes. It never retries on its own.

import {
  enrollmentMessages,
  findStepsProblem,
  seriesLimits
} from '@couriercrow/core/mail-rules'

// status is the HTTP status of Courier Crow's answer, so an app can tell, for
// example, a message that is being sent (409) from one that is not valid
// (422). It is 0 when there was no answer to refuse: a missing setting, or a
// template that could not be rendered.
export class MailClientError extends Error {
  override name = 'MailClientError'
  readonly status: number

  constructor(message: string, status = 0) {
    super(message)

    this.status = status
  }
}

export interface MailClientOptions {
  clientId?: string | undefined
  clientSecret?: string | undefined
  // For tests, and for runtimes with their own fetch.
  fetch?: typeof fetch | undefined
  // Where the Courier Crow app lives, for example https://mail.acme.dev.
  url?: string | undefined
}

// A React element, as far as the client needs to know one. Typed by shape so
// apps without React need no React types.
export interface TemplateElement {
  key: unknown
  props: unknown
  type: unknown
}

interface MessageBase {
  // Send again although the first send may have gone out. Only for a key
  // whose earlier send ended uncertain.
  allowDuplicate?: boolean
  from: string
  // Unique per message, for example `reset-${user.id}-${token.id}`. A retry
  // with the same key never sends twice.
  idempotencyKey: string
  replyTo?: string
  subject: string
  // Shown in the log. Defaults to the template's component name.
  templateName?: string
  to: string
}

export type MailMessage = MessageBase &
  ({ html: string; text: string } | { template: TemplateElement })

export type SendResult =
  | { id: string; state: 'sent' }
  | { id: string; state: 'queued' }
  // id is null when Courier Crow did not answer, so the outcome is unknown.
  | {
      id: string | null
      isOutcomeUncertain: boolean
      notice: string
      state: 'failed'
    }

export interface StoredMessage {
  createdAt: string
  failureReason: string | null
  from: string
  id: string
  idempotencyKey: string
  isOutcomeUncertain: boolean
  notice: string | null
  replyTo: string | null
  sentAt: string | null
  state: 'failed' | 'queued' | 'sent'
  subject: string
  templateName: string
  to: string
}

// One mail of a series. after is the time from the enrolment: '0 minutes',
// '12 hours', '3 days'. Steps go in order of time.
export type SeriesStep = { after: string; subject: string } & (
  | { html: string; text: string }
  | { template: TemplateElement }
)

export interface SeriesEnrollment {
  // Unique per enrolment, for example `onboarding-${user.id}`. Enrolling
  // again with the same key and content gives the same enrolment.
  key: string
  series: string
  steps: readonly SeriesStep[]
  to: string
}

export interface StoredEnrollmentStep {
  dueAt: string
  failureReason: string | null
  isOutcomeUncertain: boolean
  notice: string | null
  position: number
  sentAt: string | null
  state: 'failed' | 'queued' | 'scheduled' | 'sent' | 'skipped'
  subject: string
}

// unsubscribed: the person unsubscribed from this app's series, before or
// after the enrolment. Nothing more is sent.
export interface StoredEnrollment {
  createdAt: string
  id: string
  key: string
  series: string
  state: 'active' | 'cancelled' | 'finished' | 'unsubscribed'
  steps: readonly StoredEnrollmentStep[]
  to: string
}

// Courier Crow did not answer. Enrolling or cancelling again with the same key is
// safe.
export interface UnknownOutcome {
  id: null
  isOutcomeUncertain: true
  notice: string
  state: 'unknown'
}

export type EnrollResult = StoredEnrollment | UnknownOutcome

export interface MailClient {
  cancelEnrollment: (key: string) => Promise<EnrollResult>
  enroll: (enrollment: SeriesEnrollment) => Promise<EnrollResult>
  getEnrollment: (key: string) => Promise<StoredEnrollment>
  getMessage: (id: string) => Promise<StoredMessage>
  send: (message: MailMessage) => Promise<SendResult>
}

// Longer than the API takes for a send at most (the provider's 30 seconds
// plus 20 seconds for the stored bodies plus the database), so a slow send is
// answered rather than cut off.
const timeoutInMilliseconds = 90_000

const missingSettingsMessage =
  'Set COURIER_CROW_URL, COURIER_CROW_CLIENT_ID and COURIER_CROW_CLIENT_SECRET for this app. Run bunx couriercrow deploy to get them.'
const credentialsMessage =
  "Courier Crow rejected this app's credentials. Check COURIER_CROW_CLIENT_ID and COURIER_CROW_CLIENT_SECRET, or run bunx couriercrow rotate-app-secret <name>."
const rendererMissingMessage =
  'Install @react-email/render to send React templates, or pass html and text.'

// What an unknown outcome means, for each kind of request.
const sendUncertainty = 'The message may or may not have been sent.'
const enrollUncertainty =
  'The enrolment may or may not have been made; enrolling again with the same key is safe.'
const cancelUncertainty =
  'The enrolment may or may not have been cancelled; cancelling again is safe.'

type Answer =
  | { _tag: 'Body'; body: unknown; status: number }
  | { _tag: 'Unknown'; notice: string }

function isTimeout(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  )
}

// The { message } of an answer of ours, or null for anything else (an Access
// page, a proxy's error page).
async function messageOf(response: Response): Promise<string | null> {
  if (!(response.headers.get('content-type') ?? '').includes('application/json')) {
    return null
  }

  try {
    const body: unknown = await response.json()

    return typeof body === 'object' &&
      body !== null &&
      'message' in body &&
      typeof body.message === 'string'
      ? body.message
      : null
  } catch {
    return null
  }
}

// The origin of the app, from COURIER_CROW_URL. The service token secret goes in
// every request, so only https is taken, except for a local test server.
function appAddress(value: string): string {
  let parsed: URL

  try {
    parsed = new URL(value)
  } catch {
    throw new MailClientError('COURIER_CROW_URL must start with https://.')
  }

  const isLocal =
    parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'

  if (
    parsed.protocol !== 'https:' &&
    !(parsed.protocol === 'http:' && isLocal)
  ) {
    throw new MailClientError('COURIER_CROW_URL must start with https://.')
  }

  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw new MailClientError(
      'COURIER_CROW_URL must be the address of the app only, for example https://mail.acme.dev.'
    )
  }

  return parsed.origin
}

function notOurAnswer(status: number): MailClientError {
  return new MailClientError(
    `Courier Crow answered with status ${status} but not in the expected form. Check COURIER_CROW_URL.`,
    status
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

interface SendAnswer {
  id: string
  isOutcomeUncertain: boolean
  notice: string | null
  state: 'failed' | 'queued' | 'sent'
}

// The answer of the send endpoint, as the API writes it.
function isSendAnswer(value: unknown): value is SendAnswer {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['isOutcomeUncertain'] === 'boolean' &&
    (value['notice'] === null || typeof value['notice'] === 'string') &&
    (value['state'] === 'failed' ||
      value['state'] === 'queued' ||
      value['state'] === 'sent')
  )
}

// The answer of the enrolment endpoints, as the API writes it.
function isEnrollmentAnswer(value: unknown): value is StoredEnrollment {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['key'] === 'string' &&
    typeof value['state'] === 'string' &&
    Array.isArray(value['steps'])
  )
}

// The same checks as the API's, so a mistake shows before anything is sent.
function findEnrollmentProblem(enrollment: SeriesEnrollment): string | undefined {
  const key = enrollment.key.trim()
  const series = enrollment.series.trim()

  if (key === '') {
    return enrollmentMessages.missingKey
  }

  if ([...key].length > seriesLimits.keyLength) {
    return enrollmentMessages.keyTooLong
  }

  if (series === '') {
    return enrollmentMessages.missingSeries
  }

  if ([...series].length > seriesLimits.nameLength) {
    return enrollmentMessages.seriesTooLong
  }

  return findStepsProblem(enrollment.steps)
}

function templateNameOf(template: TemplateElement): string {
  const type = template.type

  if (typeof type === 'function') {
    const named = type as { displayName?: unknown; name?: unknown }
    const name =
      typeof named.displayName === 'string' && named.displayName !== ''
        ? named.displayName
        : named.name

    return typeof name === 'string' && name !== '' ? name : 'unnamed'
  }

  return 'unnamed'
}

type Renderer = typeof import('@react-email/render')

// The renderer is an optional peer dependency, loaded only for a template.
// `load` is for tests.
export async function renderTemplate(
  template: TemplateElement,
  load: () => Promise<Pick<Renderer, 'render'>> = () =>
    import('@react-email/render')
): Promise<{ html: string; text: string }> {
  let render: Renderer['render']

  try {
    ;({ render } = await load())
  } catch {
    throw new MailClientError(rendererMissingMessage)
  }

  // A React element by shape; the renderer takes it as one.
  const node = template as Parameters<typeof render>[0]

  return {
    html: await render(node),
    text: await render(node, { plainText: true })
  }
}

export function createMailClient(options: MailClientOptions): MailClient {
  const { clientId, clientSecret, url } = options

  if (
    clientId === undefined ||
    clientId.trim() === '' ||
    clientSecret === undefined ||
    clientSecret.trim() === '' ||
    url === undefined ||
    url.trim() === ''
  ) {
    throw new MailClientError(missingSettingsMessage)
  }

  const base = appAddress(url.trim())
  const send = options.fetch ?? globalThis.fetch

  // One request, read as the API's body, or as an unknown outcome when
  // Courier Crow did not answer. Everything else throws. `uncertainty` says what
  // the unknown outcome means for this request.
  const request = async (
    method: 'DELETE' | 'GET' | 'POST',
    path: string,
    body?: unknown,
    uncertainty = sendUncertainty
  ): Promise<Answer> => {
    // No answer at all, or one that broke off.
    const unreachable = (error: unknown): Answer => ({
      _tag: 'Unknown',
      notice: isTimeout(error)
        ? `Courier Crow at ${base} did not answer within ${timeoutInMilliseconds / 1000} seconds. ${uncertainty}`
        : `Could not reach Courier Crow at ${base}. ${uncertainty}`
    })

    let response: Response

    try {
      response = await send(`${base}${path}`, {
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        headers: {
          'cf-access-client-id': clientId,
          'cf-access-client-secret': clientSecret,
          ...(body === undefined ? {} : { 'content-type': 'application/json' })
        },
        method,
        // Access sends a request it does not let through to its sign-in
        // page. That is never an answer of ours.
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutInMilliseconds)
      })
    } catch (error) {
      return unreachable(error)
    }

    if (
      response.type === 'opaqueredirect' ||
      (response.status >= 300 && response.status < 400)
    ) {
      throw new MailClientError(credentialsMessage, response.status)
    }

    if (response.ok) {
      // The body can break off or time out like the request: that is an
      // unknown outcome too. A body that is not JSON is not our answer.
      let text: string

      try {
        text = await response.text()
      } catch (error) {
        return unreachable(error)
      }

      try {
        return {
          _tag: 'Body',
          body: JSON.parse(text) as unknown,
          status: response.status
        }
      } catch {
        throw notOurAnswer(response.status)
      }
    }

    const message = await messageOf(response)

    if (response.status >= 500) {
      return {
        _tag: 'Unknown',
        notice: `${message ?? `Courier Crow answered with status ${response.status}.`} ${uncertainty}`
      }
    }

    // Any 401 is a sign-in that failed, and a 403 without our JSON is
    // Access refusing the token. A 403 of ours says why in its message.
    if (response.status === 401 || (response.status === 403 && message === null)) {
      throw new MailClientError(credentialsMessage, response.status)
    }

    if (message === null) {
      throw new MailClientError(
        `Courier Crow answered with status ${response.status}. Check COURIER_CROW_URL.`,
        response.status
      )
    }

    throw new MailClientError(message, response.status)
  }

  const enrollmentPath = (key: string) =>
    `/api/series/enrollments/${encodeURIComponent(key)}`

  const toEnrollResult = (answer: Answer): EnrollResult => {
    if (answer._tag === 'Unknown') {
      return { id: null, isOutcomeUncertain: true, notice: answer.notice, state: 'unknown' }
    }

    if (!isEnrollmentAnswer(answer.body)) {
      throw notOurAnswer(answer.status)
    }

    return answer.body
  }

  return {
    cancelEnrollment: async (key) =>
      toEnrollResult(
        await request('DELETE', enrollmentPath(key), undefined, cancelUncertainty)
      ),

    enroll: async (enrollment) => {
      const problem = findEnrollmentProblem(enrollment)

      if (problem !== undefined) {
        throw new MailClientError(problem)
      }

      // Every step is rendered now: what is sent later is fixed here.
      const steps = await Promise.all(
        enrollment.steps.map(async (step) => {
          const content =
            'template' in step
              ? await renderTemplate(step.template)
              : { html: step.html, text: step.text }

          return { after: step.after, html: content.html, subject: step.subject, text: content.text }
        })
      )

      return toEnrollResult(
        await request(
          'POST',
          '/api/series/enrollments',
          { key: enrollment.key, series: enrollment.series, steps, to: enrollment.to },
          enrollUncertainty
        )
      )
    },

    getEnrollment: async (key) => {
      const answer = await request('GET', enrollmentPath(key))

      if (answer._tag === 'Unknown') {
        throw new MailClientError(answer.notice.replace(` ${sendUncertainty}`, ' Try again.'))
      }

      if (!isEnrollmentAnswer(answer.body)) {
        throw notOurAnswer(answer.status)
      }

      return answer.body
    },

    getMessage: async (id) => {
      const answer = await request(
        'GET',
        `/api/transactional/messages/${encodeURIComponent(id)}`
      )

      if (answer._tag === 'Unknown') {
        throw new MailClientError(answer.notice.replace(` ${sendUncertainty}`, ' Try again.'))
      }

      if (
        !isRecord(answer.body) ||
        typeof answer.body['id'] !== 'string' ||
        typeof answer.body['state'] !== 'string'
      ) {
        throw notOurAnswer(answer.status)
      }

      return answer.body as unknown as StoredMessage
    },

    send: async (message) => {
      const content =
        'template' in message
          ? await renderTemplate(message.template)
          : { html: message.html, text: message.text }
      const templateName =
        message.templateName ??
        ('template' in message ? templateNameOf(message.template) : 'unnamed')

      const answer = await request('POST', '/api/transactional/messages', {
        ...(message.allowDuplicate === undefined
          ? {}
          : { allowDuplicate: message.allowDuplicate }),
        from: message.from,
        html: content.html,
        idempotencyKey: message.idempotencyKey,
        ...(message.replyTo === undefined ? {} : { replyTo: message.replyTo }),
        subject: message.subject,
        templateName,
        text: content.text,
        to: message.to
      })

      if (answer._tag === 'Unknown') {
        return {
          id: null,
          isOutcomeUncertain: true,
          notice: answer.notice,
          state: 'failed'
        }
      }

      const result = answer.body

      if (!isSendAnswer(result)) {
        throw notOurAnswer(answer.status)
      }

      return result.state === 'failed'
        ? {
            id: result.id,
            isOutcomeUncertain: result.isOutcomeUncertain,
            notice: result.notice ?? 'The message was not sent.',
            state: 'failed'
          }
        : { id: result.id, state: result.state }
    }
  }
}
