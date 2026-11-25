import { expect, test } from 'bun:test'

import { createMailClient, MailClientError } from './mail-client'

interface Recorded {
  body: unknown
  headers: Record<string, string>
  method: string
  url: string
}

function fakeFetch(answers: readonly (Response | Error)[]) {
  const requests: Recorded[] = []
  const queue = [...answers]

  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      method: init?.method ?? 'GET',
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

const options = {
  clientId: 'client-shop',
  clientSecret: 'secret-shop',
  url: 'https://mail.acme.dev'
}

const enrollment = {
  createdAt: '2026-11-24T10:00:00.000Z',
  id: 'enrollment-1',
  key: 'onboarding-kim',
  series: 'onboarding',
  state: 'active',
  steps: [
    {
      dueAt: '2026-11-24T10:00:00.000Z',
      failureReason: null,
      isOutcomeUncertain: false,
      notice: null,
      position: 1,
      sentAt: null,
      state: 'scheduled',
      subject: 'Welcome'
    }
  ],
  to: 'kim@example.com'
}

const onboarding = {
  key: 'onboarding-kim',
  series: 'onboarding',
  steps: [
    { after: '0 minutes', html: '<p>Welcome, Kim</p>', subject: 'Welcome', text: 'Welcome, Kim' },
    { after: '3 days', html: '<p>Tips</p>', subject: 'Three tips', text: 'Tips' }
  ],
  to: 'kim@example.com'
}

test('enrols with every step rendered, and gives the enrolment', async () => {
  const { fetch, requests } = fakeFetch([Response.json(enrollment)])
  const mail = createMailClient({ ...options, fetch })

  expect<unknown>(await mail.enroll(onboarding)).toEqual(enrollment)
  expect(requests.length).toEqual(1)
  expect(requests[0]?.method).toEqual('POST')
  expect(requests[0]?.url).toEqual('https://mail.acme.dev/api/series/enrollments')
  expect(requests[0]?.headers['cf-access-client-id']).toEqual('client-shop')

  const body = requests[0]?.body as {
    steps: { after: string; html: string; subject: string; text: string }[]
  }

  expect(body.steps.map((step) => [step.after, step.subject, step.text])).toEqual([
    ['0 minutes', 'Welcome', 'Welcome, Kim'],
    ['3 days', 'Three tips', 'Tips']
  ])
  expect<unknown>(body).toEqual({
    key: 'onboarding-kim',
    series: 'onboarding',
    steps: [
      { after: '0 minutes', html: '<p>Welcome, Kim</p>', subject: 'Welcome', text: 'Welcome, Kim' },
      { after: '3 days', html: '<p>Tips</p>', subject: 'Three tips', text: 'Tips' }
    ],
    to: 'kim@example.com'
  })
})

test.each([
  ['no key', { ...onboarding, key: ' ' }, 'Give every enrolment a key, for example onboarding-<user id>. It makes retries safe and lets you cancel it.'],
  ['no series name', { ...onboarding, series: '' }, "Name the series, for example series: 'onboarding'."],
  ['a step without a subject', { ...onboarding, steps: [{ after: '1 day', html: 'x', subject: '', text: 'x' }] }, 'Step 1 needs a subject.'],
  ['a bad duration',{ ...onboarding, steps: [{ after: '3 weeks', html: 'x', subject: 'x', text: 'x' }] }, '"3 weeks" is not a duration. Use minutes, hours or days, for example "3 days".'],
  ['too many steps', { ...onboarding, steps: Array.from({ length: 12 }, () => ({ after: '1 day', html: 'x', subject: 'x', text: 'x' })) }, 'A series can have at most 10 steps. This one has 12.'],
  ['a step too far out', { ...onboarding, steps: [{ after: '120 days', html: 'x', subject: 'x', text: 'x' }] }, 'The last step is 120 days after enrolment. The limit is 90 days.'],
  ['steps out of order', { ...onboarding, steps: [{ after: '5 days', html: 'x', subject: 'x', text: 'x' }, { after: '2 days', html: 'x', subject: 'x', text: 'x' }] }, 'Steps must be in order of time. Step 2 (2 days) comes before step 1 (5 days).']
])('refuses %s before sending anything', async (_situation, enrolment, message) => {
  const { fetch, requests } = fakeFetch([])
  const mail = createMailClient({ ...options, fetch })

  await expect(mail.enroll(enrolment)).rejects.toEqual(new MailClientError(message))
  expect(requests).toEqual([])
})

test("throws Courier Crow's message for a refused enrolment, with its status", async () => {
  const message = 'key "onboarding-kim" was already used for a different enrolment. Use a new key.'
  const { fetch } = fakeFetch([Response.json({ message }, { status: 422 })])
  const error = await createMailClient({ ...options, fetch })
    .enroll(onboarding)
    .catch((caught: unknown) => caught)

  expect(error).toEqual(new MailClientError(message, 422))
  expect((error as MailClientError).status).toEqual(422)
})

test('no answer is an unknown outcome, not an error, and says that enrolling again is safe', async () => {
  const { fetch } = fakeFetch([new TypeError('fetch failed'), Response.json({ message: 'boom' }, { status: 500 })])
  const mail = createMailClient({ ...options, fetch })

  expect([await mail.enroll(onboarding), await mail.enroll(onboarding)]).toEqual([
    {
      id: null,
      isOutcomeUncertain: true,
      notice:
        'Could not reach Courier Crow at https://mail.acme.dev. The enrolment may or may not have been made; enrolling again with the same key is safe.',
      state: 'unknown'
    },
    {
      id: null,
      isOutcomeUncertain: true,
      notice:
        'boom The enrolment may or may not have been made; enrolling again with the same key is safe.',
      state: 'unknown'
    }
  ])
})

test('cancels and reads an enrolment by its key', async () => {
  const cancelled = { ...enrollment, state: 'cancelled' }
  const { fetch, requests } = fakeFetch([Response.json(cancelled), Response.json(cancelled)])
  const mail = createMailClient({ ...options, fetch })

  expect<unknown>([
    await mail.cancelEnrollment('onboarding/kim'),
    await mail.getEnrollment('onboarding/kim')
  ]).toEqual([
    cancelled,
    cancelled
  ])
  expect(requests.map((request) => [request.method, request.url])).toEqual([
    ['DELETE', 'https://mail.acme.dev/api/series/enrollments/onboarding%2Fkim'],
    ['GET', 'https://mail.acme.dev/api/series/enrollments/onboarding%2Fkim']
  ])
})

test('a cancel without an answer is an unknown outcome; a read without one throws', async () => {
  const { fetch } = fakeFetch([new TypeError('fetch failed'), new TypeError('fetch failed')])
  const mail = createMailClient({ ...options, fetch })

  expect(await mail.cancelEnrollment('onboarding-kim')).toEqual({
    id: null,
    isOutcomeUncertain: true,
    notice:
      'Could not reach Courier Crow at https://mail.acme.dev. The enrolment may or may not have been cancelled; cancelling again is safe.',
    state: 'unknown'
  })
  await expect(mail.getEnrollment('onboarding-kim')).rejects.toEqual(
    new MailClientError('Could not reach Courier Crow at https://mail.acme.dev. Try again.')
  )
})

test('an unknown key throws with the 404', async () => {
  const message = 'This app has no enrolment with that key. Check the key.'
  const { fetch } = fakeFetch([Response.json({ message }, { status: 404 })])

  await expect(createMailClient({ ...options, fetch }).getEnrollment('nope')).rejects.toEqual(
    new MailClientError(message, 404)
  )
})

test('an answer that is not an enrolment throws', async () => {
  const { fetch } = fakeFetch([Response.json({ id: 'x' })])

  await expect(createMailClient({ ...options, fetch }).enroll(onboarding)).rejects.toEqual(
    new MailClientError(
      'Courier Crow answered with status 200 but not in the expected form. Check COURIER_CROW_URL.',
      200
    )
  )
})
