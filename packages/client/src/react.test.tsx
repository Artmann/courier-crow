import { expect, test } from 'bun:test'

import { MailClientError as BaseMailClientError } from './index'
import { createMailClient, MailClientError } from './react'

interface Recorded {
  body: unknown
  url: string
}

function fakeFetch(answers: readonly Response[]) {
  const requests: Recorded[] = []
  const queue = [...answers]

  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      url: String(input)
    })

    const answer = queue.shift()

    if (answer === undefined) {
      throw new Error('No answer left in the test.')
    }

    return answer
  }

  return { fetch: fetch as typeof globalThis.fetch, requests }
}

const options = {
  clientId: 'client-shop',
  clientSecret: 'secret-shop',
  url: 'https://mail.acme.dev'
}

const sent = { id: 'message-1', isOutcomeUncertain: false, notice: null, state: 'sent' }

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

const message = {
  from: 'no-reply@acme.dev',
  idempotencyKey: 'welcome-kim',
  subject: 'Welcome',
  to: 'kim@example.com'
}

test('a React template is sent as HTML and plain text, named after the component', async () => {
  const { fetch, requests } = fakeFetch([Response.json(sent)])
  const mail = createMailClient({ ...options, fetch })

  expect<unknown>(await mail.send({ ...message, template: <Welcome name="Kim" /> })).toEqual({
    id: 'message-1',
    state: 'sent'
  })

  const body = requests[0]?.body as { html: string; templateName: string; text: string }

  expect(body.html).toContain('<h1>Welcome, <!-- -->Kim</h1>')
  expect(body.text).toEqual('WELCOME, KIM\n\nThanks for signing up.')
  expect(body.templateName).toEqual('Welcome')
})

test('takes html and text too, and a templateName wins over the component name', async () => {
  const { fetch, requests } = fakeFetch([Response.json(sent), Response.json(sent)])
  const mail = createMailClient({ ...options, fetch })

  await mail.send({ ...message, html: '<p>Hi</p>', templateName: 'hi', text: 'Hi' })
  await mail.send({ ...message, template: <Welcome name="Kim" />, templateName: 'welcome' })

  expect(
    requests.map((request) => {
      const body = request.body as { html: string; templateName: string; text: string }

      return [body.templateName, body.text]
    })
  ).toEqual([
    ['hi', 'Hi'],
    ['welcome', 'WELCOME, KIM\n\nThanks for signing up.']
  ])
})

test('enrols with every step rendered', async () => {
  const enrollment = {
    createdAt: '2026-11-24T10:00:00.000Z',
    id: 'enrollment-1',
    key: 'onboarding-kim',
    series: 'onboarding',
    state: 'active',
    steps: [],
    to: 'kim@example.com'
  }
  const { fetch, requests } = fakeFetch([Response.json(enrollment)])
  const mail = createMailClient({ ...options, fetch })

  await mail.enroll({
    key: 'onboarding-kim',
    series: 'onboarding',
    steps: [
      { after: '0 minutes', subject: 'Welcome', template: <Welcome name="Kim" /> },
      { after: '3 days', html: '<p>Tips</p>', subject: 'Three tips', text: 'Tips' }
    ],
    to: 'kim@example.com'
  })

  const body = requests[0]?.body as { steps: { after: string; subject: string; text: string }[] }

  expect(body.steps.map((step) => [step.after, step.subject, step.text])).toEqual([
    ['0 minutes', 'Welcome', 'WELCOME, KIM\n\nThanks for signing up.'],
    ['3 days', 'Three tips', 'Tips']
  ])
})

test('both entries throw the same MailClientError', () => {
  expect(MailClientError).toEqual(BaseMailClientError)
  expect(() => createMailClient({})).toThrow(BaseMailClientError)
})
