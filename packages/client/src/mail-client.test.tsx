import { expect, test } from 'bun:test'

import { createMailClient, MailClientError } from './mail-client'

interface Recorded {
  body: unknown
  headers: Record<string, string>
  method: string
  redirect: string | undefined
  signal: boolean
  url: string
}

// A fetch that records each request and answers with the next response, or
// throws the next error.
function fakeFetch(answers: readonly (Response | Error)[]) {
  const requests: Recorded[] = []
  const queue = [...answers]

  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers)

    requests.push({
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      headers: Object.fromEntries(headers.entries()),
      method: init?.method ?? 'GET',
      redirect: init?.redirect,
      signal: init?.signal instanceof AbortSignal,
      url: String(input)
    })

    const answer = queue.shift()

    if (answer === undefined) {
      throw new Error('No answer left in the test.')
    }

    if (answer instanceof Error) {
      throw answer
    }

    return answer
  }

  return { fetch: fetch as typeof globalThis.fetch, requests }
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status })
}

const options = {
  clientId: 'client-shop',
  clientSecret: 'secret-shop',
  url: 'https://mail.acme.dev/'
}

const message = {
  from: 'no-reply@acme.dev',
  html: '<p>Welcome, Kim</p>',
  idempotencyKey: 'welcome-kim',
  subject: 'Welcome',
  templateName: 'welcome',
  text: 'Welcome, Kim',
  to: 'kim@example.com'
}

const sent = { id: 'message-1', isOutcomeUncertain: false, notice: null, state: 'sent' }

const credentialsMessage =
  "Courier Crow rejected this app's credentials. Check COURIER_CROW_CLIENT_ID and COURIER_CROW_CLIENT_SECRET, or run bunx couriercrow rotate-app-secret <name>."

test('sends with the service token headers and gives the result', async () => {
  const { fetch, requests } = fakeFetch([json(sent)])
  const mail = createMailClient({ ...options, fetch })

  expect(await mail.send({ ...message, replyTo: 'hello@acme.dev' })).toEqual({
    id: 'message-1',
    state: 'sent'
  })
  expect(requests).toEqual([
    {
      body: { ...message, replyTo: 'hello@acme.dev' },
      headers: {
        'cf-access-client-id': 'client-shop',
        'cf-access-client-secret': 'secret-shop',
        'content-type': 'application/json'
      },
      method: 'POST',
      redirect: 'manual',
      signal: true,
      url: 'https://mail.acme.dev/api/transactional/messages'
    }
  ])
})

test('sending again with the same key gives the first result', async () => {
  const { fetch, requests } = fakeFetch([json(sent), json(sent)])
  const mail = createMailClient({ ...options, fetch })

  const first = await mail.send(message)
  const second = await mail.send(message)

  expect(second).toEqual(first)
  expect(requests.map((request) => (request.body as { idempotencyKey: string }).idempotencyKey)).toEqual([
    'welcome-kim',
    'welcome-kim'
  ])
})

test('a failed send is a result with the notice, not an error', async () => {
  const failed = {
    id: 'message-1',
    isOutcomeUncertain: false,
    notice: 'The message to kim@example.com was not sent: refused.',
    state: 'failed' as const
  }
  const { fetch } = fakeFetch([json(failed)])

  expect(await createMailClient({ ...options, fetch }).send(message)).toEqual(failed)
})

test('a message the API refuses throws with the API message', async () => {
  const refused = 'shop can only send from acme.dev addresses.'
  const { fetch } = fakeFetch([
    json({ message: refused }, 422),
    json({ message: 'This message is being sent. Try again in a moment.' }, 409)
  ])
  const mail = createMailClient({ ...options, fetch })

  expect(await mail.send(message).catch((error: unknown) => error)).toEqual(
    new MailClientError(refused, 422)
  )
  expect(await mail.send(message).catch((error: unknown) => error)).toEqual(
    new MailClientError('This message is being sent. Try again in a moment.', 409)
  )
})

test('a refusal carries the status, so an app can tell a 409 from a 422', async () => {
  const { fetch } = fakeFetch([
    json({ message: 'This message is being sent. Try again in a moment.' }, 409),
    json({ message: 'shop can only send from acme.dev addresses.' }, 422),
    json({ message: 'Sign in to continue.' }, 401)
  ])
  const mail = createMailClient({ ...options, fetch })
  const status = async () => {
    const error = await mail.send(message).catch((caught: unknown) => caught)

    return error instanceof MailClientError ? error.status : null
  }

  expect([await status(), await status(), await status()]).toEqual([409, 422, 401])
  expect(new MailClientError('No answer.').status).toEqual(0)
})

test('a timeout or a network failure is an uncertain result', async () => {
  const { fetch } = fakeFetch([
    new DOMException('The operation timed out.', 'TimeoutError'),
    new TypeError('fetch failed')
  ])
  const mail = createMailClient({ ...options, fetch })

  expect(await mail.send(message)).toEqual({
    id: null,
    isOutcomeUncertain: true,
    notice:
      'Courier Crow at https://mail.acme.dev did not answer within 90 seconds. The message may or may not have been sent.',
    state: 'failed'
  })
  expect(await mail.send(message)).toEqual({
    id: null,
    isOutcomeUncertain: true,
    notice:
      'Could not reach Courier Crow at https://mail.acme.dev. The message may or may not have been sent.',
    state: 'failed'
  })
})

test('a body that breaks off while it is read is an uncertain result', async () => {
  const broken = new Response(
    new ReadableStream({
      pull(controller) {
        controller.error(new TypeError('The connection was reset.'))
      }
    }),
    { headers: { 'content-type': 'application/json' }, status: 200 }
  )
  const { fetch } = fakeFetch([broken])

  expect(await createMailClient({ ...options, fetch }).send(message)).toEqual({
    id: null,
    isOutcomeUncertain: true,
    notice:
      'Could not reach Courier Crow at https://mail.acme.dev. The message may or may not have been sent.',
    state: 'failed'
  })
})

test('a 2xx that is not our answer throws', async () => {
  const notOurs = new MailClientError(
    'Courier Crow answered with status 200 but not in the expected form. Check COURIER_CROW_URL.',
    200
  )
  const { fetch } = fakeFetch([
    new Response('<html>Welcome</html>', {
      headers: { 'content-type': 'text/html' },
      status: 200
    }),
    json({ hello: 'world' }),
    new Response('<html>Welcome</html>', { status: 200 })
  ])
  const mail = createMailClient({ ...options, fetch })

  expect(await mail.send(message).catch((error: unknown) => error)).toEqual(notOurs)
  expect(await mail.send(message).catch((error: unknown) => error)).toEqual(notOurs)
  expect(await mail.getMessage('m1').catch((error: unknown) => error)).toEqual(notOurs)
})

test('an error on the server is an uncertain result', async () => {
  const { fetch } = fakeFetch([
    json({ message: 'Something went wrong on our side. Try again in a moment.' }, 500)
  ])

  expect(await createMailClient({ ...options, fetch }).send(message)).toEqual({
    id: null,
    isOutcomeUncertain: true,
    notice:
      'Something went wrong on our side. Try again in a moment. The message may or may not have been sent.',
    state: 'failed'
  })
})

test('a redirect or an Access refusal means the credentials are wrong', async () => {
  const { fetch } = fakeFetch([
    new Response(null, {
      headers: { location: 'https://acme.cloudflareaccess.com/login' },
      status: 302
    }),
    new Response('<html>Forbidden</html>', {
      headers: { 'content-type': 'text/html' },
      status: 403
    }),
    json({ message: 'Only apps declared in mail.config.ts can send through this endpoint.' }, 403),
    json({ message: 'Sign in to continue.' }, 401)
  ])
  const mail = createMailClient({ ...options, fetch })

  expect(await mail.send(message).catch((error: unknown) => error)).toEqual(
    new MailClientError(credentialsMessage, 302)
  )
  expect(await mail.send(message).catch((error: unknown) => error)).toEqual(
    new MailClientError(credentialsMessage, 403)
  )
  expect(await mail.send(message).catch((error: unknown) => error)).toEqual(
    new MailClientError(
      'Only apps declared in mail.config.ts can send through this endpoint.',
      403
    )
  )
  expect(await mail.send(message).catch((error: unknown) => error)).toEqual(
    new MailClientError(credentialsMessage, 401)
  )
})

test('a client without its settings cannot be made', () => {
  const missing = new MailClientError(
    'Set COURIER_CROW_URL, COURIER_CROW_CLIENT_ID and COURIER_CROW_CLIENT_SECRET for this app. Run bunx couriercrow deploy to get them.'
  )

  expect(() => createMailClient({ ...options, clientId: undefined })).toThrow(missing)
  expect(() => createMailClient({ ...options, clientSecret: '' })).toThrow(missing)
  expect(() => createMailClient({ ...options, url: undefined })).toThrow(missing)
})

test('COURIER_CROW_URL must be https and the address of the app only', () => {
  const insecure = new MailClientError('COURIER_CROW_URL must start with https://.')
  const withPath = new MailClientError(
    'COURIER_CROW_URL must be the address of the app only, for example https://mail.acme.dev.'
  )

  expect(() => createMailClient({ ...options, url: 'http://mail.acme.dev' })).toThrow(
    insecure
  )
  expect(() => createMailClient({ ...options, url: 'mail.acme.dev' })).toThrow(insecure)
  expect(() =>
    createMailClient({ ...options, url: 'https://mail.acme.dev/api' })
  ).toThrow(withPath)
  expect(() =>
    createMailClient({ ...options, url: 'https://mail.acme.dev/?x=1' })
  ).toThrow(withPath)

  for (const url of [
    'https://mail.acme.dev',
    'https://mail.acme.dev/',
    'http://localhost:8787',
    'http://127.0.0.1:8787/'
  ]) {
    expect(typeof createMailClient({ ...options, url }).send).toEqual('function')
  }
})

function Welcome({ name }: { name: string }) {
  return (
    <html lang="en">
      <body>
        <h1>Welcome, {name}</h1>
        <p>Thanks for signing up.</p>
      </body>
    </html>
  )
}

test('a React template is sent as HTML and plain text, named after the component', async () => {
  const { fetch, requests } = fakeFetch([json(sent)])
  const mail = createMailClient({ ...options, fetch })
  const { html: _html, text: _text, templateName: _name, ...rest } = message

  await mail.send({ ...rest, template: <Welcome name="Kim" /> })

  const body = requests[0]?.body as { html: string; templateName: string; text: string }

  expect(body.html).toContain('<h1>Welcome, <!-- -->Kim</h1>')
  expect(body.text).toEqual('WELCOME, KIM\n\nThanks for signing up.')
  expect(body.templateName).toEqual('Welcome')
})

test('reads one message of the app', async () => {
  const stored = { id: 'message-1', state: 'sent', subject: 'Welcome' }
  const { fetch, requests } = fakeFetch([json(stored)])

  expect<unknown>(
    await createMailClient({ ...options, fetch }).getMessage('message-1')
  ).toEqual(stored)
  expect(requests.map((request) => [request.method, request.url])).toEqual([
    ['GET', 'https://mail.acme.dev/api/transactional/messages/message-1']
  ])
})
