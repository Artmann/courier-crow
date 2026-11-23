import { expect, spyOn, test } from 'bun:test'

import worker from './worker'
import type { Environment } from './worker'

function environmentWith(overrides: Partial<Environment>): Environment {
  return {
    ACCESS_AUDIENCE: 'audience',
    ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
    ASSETS: { fetch: () => Promise.resolve(new Response('from assets')) },
    AUTHENTICATION_HOST: '',
    // Never reached: the tests stop before a database is needed.
    DATABASE: undefined as never,
    DEPLOY_CLIENT_ID: 'client',
    MAIL_STORE: undefined as never,
    SEND_EMAIL: undefined as never,
    ...overrides
  }
}

const generic = {
  message: 'Something went wrong on our side. Try again in a moment.'
}

test('paths outside /api/ are served from the assets', async () => {
  const response = await worker.fetch(
    new Request('https://mail.acme.dev/inbox'),
    environmentWith({})
  )

  expect(await response.text()).toEqual('from assets')
})

test('a missing or empty variable fails every API request and is logged', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => undefined)

  try {
    for (const name of [
      'ACCESS_AUDIENCE',
      'ACCESS_TEAM_DOMAIN',
      'DEPLOY_CLIENT_ID'
    ] as const) {
      log.mockClear()

      const response = await worker.fetch(
        new Request('https://mail.acme.dev/api/me'),
        environmentWith({ [name]: '' })
      )

      expect({
        body: await response.json(),
        logged: String(log.mock.calls[0]?.[0]).includes(name),
        status: response.status
      }).toEqual({ body: generic, logged: true, status: 500 })
    }
  } finally {
    log.mockRestore()
  }
})
