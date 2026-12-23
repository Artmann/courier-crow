import { accentPalette } from '@couriercrow/core/mail-rules'
import { afterEach, describe, expect, it, jest } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'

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
  it('shows the list of every mailbox at /', async () => {
    serve(
      me([
        { address: 'a@old.io', state: 'archived', unreadCount: 0 },
        { address: 'hello@acme.dev', state: 'active', unreadCount: 3 }
      ])
    )

    renderApp('/')

    expect(await screen.findByText('You are all caught up.')).not.toBeNull()
    expect(screen.getByTestId('location').textContent).toEqual('/')
    expect(screen.getByRole('heading', { name: 'From all mailboxes' })).not.toBeNull()
    expect(document.title).toEqual('(3) Courier Crow')
  })

  it('uses the name and accent colour of app.branding', async () => {
    serve({
      ...me([{ address: 'hello@acme.dev', state: 'active', unreadCount: 2 }]),
      branding: { accentColor: '#fde047', name: 'Acme Mail' }
    })

    const { unmount } = renderApp('/')

    expect(await screen.findByText('You are all caught up.')).not.toBeNull()
    expect(document.title).toEqual('(2) Acme Mail')
    expect(screen.getByRole('heading', { level: 1, name: 'Acme Mail' })).not.toBeNull()
    const palette = accentPalette('#fde047')

    expect(
      [
        '--accent',
        '--accent-foreground',
        '--accent-soft-dark',
        '--accent-soft-light',
        '--accent-text-dark',
        '--accent-text-light'
      ].map((name) => document.documentElement.style.getPropertyValue(name))
    ).toEqual([
      '#fde047',
      '#0b0f19',
      palette.dark.soft,
      palette.light.soft,
      palette.dark.text,
      palette.light.text
    ])

    unmount()

    expect(document.documentElement.style.getPropertyValue('--accent')).toEqual('')
  })

  it('keeps its own accent without app.branding', async () => {
    serve(me([{ address: 'hello@acme.dev', state: 'active', unreadCount: 0 }]))

    renderApp('/')

    expect(await screen.findByText('You are all caught up.')).not.toBeNull()
    expect(document.title).toEqual('Courier Crow')
    expect(document.documentElement.style.getPropertyValue('--accent')).toEqual('')
  })

  it('shows the list when every mailbox is archived', async () => {
    serve(me([{ address: 'a@old.io', state: 'archived', unreadCount: 0 }]))

    renderApp('/')

    expect(await screen.findByText('You are all caught up.')).not.toBeNull()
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

  it('names the screens after app.branding once /api/me has answered, and Courier Crow before', async () => {
    let answer: (response: Response) => void = () => {}

    mockFetch((url) =>
      url.pathname === '/api/me'
        ? new Promise<Response>((resolve) => {
            answer = resolve
          })
        : jsonResponse({ nextCursor: null, threads: [] })
    )

    renderApp('/')

    expect(screen.getByRole('heading', { level: 1 }).textContent).toEqual('Courier Crow')

    await act(async () => {
      answer(jsonResponse({ ...me([]), branding: { accentColor: null, name: 'Acme Mail' } }))
      await Promise.resolve()
    })

    expect(await screen.findByText(/You do not have access to any mailbox yet/)).not.toBeNull()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toEqual('Acme Mail')
  })

  it('shows the log of an app at /apps/:name, and a person with only apps starts there', async () => {
    mockFetch((url) => {
      if (url.pathname === '/api/me') {
        return jsonResponse({
          ...me([]),
          apps: [{ domain: 'acme.dev', name: 'shop' }]
        })
      }

      return jsonResponse({ messages: [], nextCursor: null })
    })

    renderApp('/')

    expect(
      await screen.findByText(
        'shop has not sent any mail yet. See the README for how to send from your app.'
      )
    ).not.toBeNull()
    expect(screen.getByTestId('location').textContent).toEqual('/apps/shop')
    expect(
      screen.getByRole('link', { name: 'shop' }).getAttribute('aria-current')
    ).toEqual('page')
  })

  it('shows the series and the unsubscribed tabs of an app at their own addresses', async () => {
    mockFetch((url) => {
      if (url.pathname === '/api/me') {
        return jsonResponse({ ...me([]), apps: [{ domain: 'acme.dev', name: 'shop' }] })
      }

      return jsonResponse(
        url.pathname.endsWith('/enrollments')
          ? { enrollments: [], nextCursor: null }
          : { nextCursor: null, suppressions: [] }
      )
    })

    renderApp('/apps/shop/series')

    expect(
      await screen.findByText(
        'shop has not enrolled anyone in a series yet. See the README for how to send a series.'
      )
    ).not.toBeNull()
    expect(
      screen.getByRole('link', { name: 'Series' }).getAttribute('aria-current')
    ).toEqual('page')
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

  it('matches the address in the URL whatever its case, and writes it the way it is stored', async () => {
    serve(me([{ address: 'hello@acme.dev', state: 'active', unreadCount: 0 }]))

    renderApp('/Hello@Acme.dev/compose')

    expect(await screen.findByRole('form', { name: 'New message' })).not.toBeNull()
    expect(screen.getByTestId('location').textContent).toEqual(
      '/hello%40acme.dev/compose'
    )
    expect(screen.queryByText(/You do not have access/)).toBeNull()
  })

  it('opens the list of one mailbox at its address', async () => {
    serve(me([{ address: 'hello@acme.dev', state: 'active', unreadCount: 0 }]))

    renderApp('/hello@acme.dev')

    expect(await screen.findByRole('heading', { name: 'From hello@acme.dev' })).not.toBeNull()
    expect(screen.getByTestId('location').textContent).toEqual('/')
  })

  it('shows the compose form with a back control on the compose route', async () => {
    serve(me([{ address: 'hello@acme.dev', state: 'active', unreadCount: 0 }]))

    renderApp('/hello@acme.dev/compose')

    expect(await screen.findByRole('form', { name: 'New message' })).not.toBeNull()
    expect(
      screen.getByRole('link', { name: 'Back to list' }).getAttribute('href')
    ).toEqual('/')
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

    renderApp('/')

    expect(await screen.findByText('You are all caught up.')).not.toBeNull()

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await new Promise((resolve) => setTimeout(resolve, 50))
    })

    expect(calls).toBeGreaterThan(1)
    expect(screen.getByRole('region', { name: 'Threads' })).not.toBeNull()
    expect(screen.getByText('You are all caught up.')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('polls /api/me once a minute however many components read it', async () => {
    let calls = 0

    mockFetch((url) => {
      if (url.pathname === '/api/me') {
        calls += 1

        return jsonResponse(
          me([{ address: 'hello@acme.dev', state: 'active', unreadCount: 0 }])
        )
      }

      if (url.pathname === '/api/threads/t1') {
        return jsonResponse({
          id: 't1',
          isArchived: false,
          isRead: true,
          mailbox: 'hello@acme.dev',
          messages: [],
          subject: 'Pricing'
        })
      }

      return jsonResponse({ nextCursor: null, threads: [] })
    })

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } }
    })

    // The shell, the mailbox route and the thread view all read /api/me.
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/hello@acme.dev/t1']}>
          <AppRoutes />
        </MemoryRouter>
      </QueryClientProvider>
    )

    await screen.findByRole('heading', { name: 'Pricing' })

    const observers = client.getQueryCache().find({ queryKey: ['me'] })?.observers ?? []
    const polling = observers.filter(
      (observer) => typeof observer.options.refetchInterval === 'number'
    )

    // Several components read the query, and exactly one of them polls it, so
    // there is one request a minute and not one per component.
    expect(observers.length).toBeGreaterThan(1)
    expect(polling).toHaveLength(1)
    expect(polling[0]?.options.refetchInterval).toEqual(60_000)
    expect(calls).toBeGreaterThan(0)
  })

  it('sends exactly one /api/me request when a minute passes, with several readers mounted', async () => {
    let calls = 0

    mockFetch((url) => {
      if (url.pathname === '/api/me') {
        calls += 1

        return jsonResponse(
          me([{ address: 'hello@acme.dev', state: 'active', unreadCount: 0 }])
        )
      }

      if (url.pathname === '/api/threads/t1') {
        return jsonResponse({
          id: 't1',
          isArchived: false,
          isRead: true,
          mailbox: 'hello@acme.dev',
          messages: [],
          subject: 'Pricing'
        })
      }

      return jsonResponse({ nextCursor: null, threads: [] })
    })

    // The clock is faked before anything is mounted, so the interval the shell
    // starts is the faked one.
    jest.useFakeTimers()

    // Answers and renders are scheduled with timers, so a little time passes
    // with each turn.
    const settle = () =>
      act(async () => {
        for (let turn = 0; turn < 30; turn += 1) {
          jest.advanceTimersByTime(1)
          await Promise.resolve()
        }
      })

    try {
      // The shell, the mailbox route and the thread view all read /api/me.
      renderApp('/hello@acme.dev/t1')
      await settle()
      await settle()

      expect(screen.queryByRole('heading', { name: 'Pricing' })).not.toBeNull()

      const before = calls

      jest.advanceTimersByTime(55_000)
      await settle()

      expect(calls).toEqual(before)

      jest.advanceTimersByTime(10_000)
      await settle()

      expect(calls).toEqual(before + 1)
    } finally {
      jest.useRealTimers()
    }
  })

  it('shows the message of a failed /api/me request', async () => {
    mockFetch(() => jsonResponse({ message: 'Something went wrong. Try again.' }, 500))

    renderApp('/')

    expect(await screen.findByText('Something went wrong. Try again.')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Try again' })).not.toBeNull()
  })
})
