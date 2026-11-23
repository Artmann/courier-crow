import { afterEach, describe, expect, it } from 'bun:test'
import { act, screen } from '@testing-library/react'
import { useLocation } from 'react-router'

import { AppRoutes } from './app'
import type { Me } from './api/types'
import { jsonResponse, mockFetch, renderWithProviders } from './test-utils'

const originalFetch = globalThis.fetch

afterEach(() => {
  Reflect.set(globalThis, 'fetch', originalFetch)
})

function me(mailboxes: Me['mailboxes']): Me {
  return { email: 'sam@acme.dev', mailboxes, name: 'Sam' }
}

function serve(body: Me) {
  return mockFetch((url) => {
    if (url.pathname === '/api/me') {
      return jsonResponse(body)
    }

    return jsonResponse({ nextCursor: null, threads: [] })
  })
}

function renderApp(route: string) {
  return renderWithProviders(
    <>
      <AppRoutes />
      <Location />
    </>,
    route
  )
}

function Location() {
  return <p data-testid="location">{useLocation().pathname}</p>
}

describe('AppRoutes', () => {
  it('redirects / to the first active mailbox', async () => {
    serve(
      me([
        { address: 'a@old.io', state: 'archived', unreadCount: 0 },
        { address: 'hello@acme.dev', state: 'active', unreadCount: 3 }
      ])
    )

    renderApp('/')

    expect(await screen.findByText('No mail in hello@acme.dev yet.')).not.toBeNull()
    expect(screen.getByTestId('location').textContent).toEqual(
      '/hello%40acme.dev'
    )
    expect(document.title).toEqual('(3) Mailbox')
  })

  it('redirects / to the first mailbox when none is active', async () => {
    serve(me([{ address: 'a@old.io', state: 'archived', unreadCount: 0 }]))

    renderApp('/')

    expect(await screen.findByText('No mail in a@old.io yet.')).not.toBeNull()
  })

  it('tells a person without mailboxes to ask the owner', async () => {
    serve(me([]))

    renderApp('/')

    expect(
      await screen.findByText(
        'You do not have access to any mailbox yet. Ask the owner to add you in mail.config.ts.'
      )
    ).not.toBeNull()
  })

  it('tells a person when the address in the URL is not theirs', async () => {
    serve(me([{ address: 'hello@acme.dev', state: 'active', unreadCount: 0 }]))

    renderApp('/billing@acme.dev')

    expect(
      await screen.findByText(
        'You do not have access to billing@acme.dev. Ask the owner to add you to that mailbox in mail.config.ts.'
      )
    ).not.toBeNull()
    expect(
      screen.getByRole('link', { name: 'Back to your mailboxes' }).getAttribute('href')
    ).toEqual('/')
  })

  it('shows the compose form with a back control on the compose route', async () => {
    serve(me([{ address: 'hello@acme.dev', state: 'active', unreadCount: 0 }]))

    renderApp('/hello@acme.dev/compose')

    expect(await screen.findByRole('form', { name: 'New message' })).not.toBeNull()
    expect(
      screen.getByRole('link', { name: 'Back to hello@acme.dev' }).getAttribute('href')
    ).toEqual('/hello%40acme.dev')
  })

  it('keeps the app on screen when a later refresh of /api/me fails', async () => {
    let calls = 0

    mockFetch((url) => {
      if (url.pathname !== '/api/me') {
        return jsonResponse({ nextCursor: null, threads: [] })
      }

      calls += 1

      if (calls === 1) {
        return jsonResponse(
          me([{ address: 'hello@acme.dev', state: 'active', unreadCount: 0 }])
        )
      }

      return jsonResponse({ message: 'Something went wrong. Try again.' }, 500)
    })

    renderApp('/hello@acme.dev')

    expect(await screen.findByText('No mail in hello@acme.dev yet.')).not.toBeNull()

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await new Promise((resolve) => setTimeout(resolve, 50))
    })

    expect(calls).toBeGreaterThan(1)
    expect(screen.getByRole('navigation', { name: 'Mailboxes' })).not.toBeNull()
    expect(screen.getByText('No mail in hello@acme.dev yet.')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('shows the message of a failed /api/me request', async () => {
    mockFetch(() => jsonResponse({ message: 'Something went wrong. Try again.' }, 500))

    renderApp('/')

    expect(await screen.findByText('Something went wrong. Try again.')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Try again' })).not.toBeNull()
  })
})
