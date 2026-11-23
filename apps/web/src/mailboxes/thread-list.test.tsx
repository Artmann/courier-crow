import { afterEach, describe, expect, it } from 'bun:test'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Link, Route, Routes, useLocation } from 'react-router'

import type { ThreadPage, ThreadSummary } from '../api/types'
import { jsonResponse, mockFetch, renderWithProviders } from '../test-utils'
import { ThreadList } from './thread-list'

const originalFetch = globalThis.fetch

afterEach(() => {
  Reflect.set(globalThis, 'fetch', originalFetch)
  Reflect.deleteProperty(globalThis, 'IntersectionObserver')
})

function thread(id: string, overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id,
    isRead: true,
    lastMessageAt: '2020-03-01T10:42:00Z',
    participants: ['Sam Lee'],
    subject: `Subject ${id}`,
    ...overrides
  }
}

function page(threads: ThreadSummary[], nextCursor: string | null = null): ThreadPage {
  return { nextCursor, threads }
}

function Location() {
  const location = useLocation()

  return <p data-testid="location">{location.pathname + location.search}</p>
}

function renderList(route = '/hello@acme.dev') {
  return renderWithProviders(
    <>
      <Routes>
        <Route
          element={<ThreadList address="hello@acme.dev" />}
          path="/:address"
        />
      </Routes>
      <Location />
    </>,
    route
  )
}

describe('ThreadList', () => {
  it('shows sender, subject and time and marks unread threads', async () => {
    const now = new Date()

    mockFetch(() =>
      jsonResponse(
        page([
          thread('t1', {
            isRead: false,
            lastMessageAt: '2020-03-01T10:42:00Z',
            participants: ['Sam Lee', 'Ana'],
            subject: 'Re: Pricing'
          }),
          thread('t2', {
            lastMessageAt: now.toISOString(),
            participants: ['Stripe'],
            subject: 'Your payout'
          })
        ])
      )
    )

    renderList()

    const first = await screen.findByRole('link', { name: /Re: Pricing/ })
    const second = screen.getByRole('link', { name: /Your payout/ })

    expect(first.textContent).toContain('Sam Lee, Ana')
    expect(first.querySelector('time')?.textContent).toEqual(
      new Date('2020-03-01T10:42:00Z').toLocaleDateString(undefined, {
        day: 'numeric',
        month: 'short',
        year: 'numeric'
      })
    )
    expect(second.querySelector('time')?.textContent).toEqual(
      now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    )
    expect(first.getAttribute('href')).toEqual('/hello%40acme.dev/t1')
    expect(first.querySelector('time')?.getAttribute('datetime')).toEqual(
      '2020-03-01T10:42:00Z'
    )
    expect(first.querySelector('[aria-label="Unread"]')).not.toBeNull()
    expect(second.querySelector('[aria-label="Unread"]')).toBeNull()
  })

  it('asks for the open filter first', async () => {
    const requests = mockFetch(() => jsonResponse(page([thread('t1')])))

    renderList()

    await screen.findByText('Subject t1')

    expect(requests.map((url) => url.pathname + url.search)).toEqual([
      '/api/mailboxes/hello%40acme.dev/threads?filter=open'
    ])
  })

  it('loads the next page when the Load more button is used', async () => {
    const requests = mockFetch((url) => {
      if (url.searchParams.get('cursor') === 'c1') {
        return jsonResponse(page([thread('t2')]))
      }

      return jsonResponse(page([thread('t1')], 'c1'))
    })

    renderList()

    await screen.findByText('Subject t1')
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await screen.findByText('Subject t2')

    expect(requests.map((url) => url.searchParams.get('cursor'))).toEqual([
      null,
      'c1'
    ])
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
  })

  it('loads the next page when the end of the list scrolls into view', async () => {
    let notify: (entries: { isIntersecting: boolean }[]) => void = () => {}

    class FakeObserver {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        notify = callback
      }

      disconnect() {}
      observe() {}
      unobserve() {}
    }

    Reflect.set(globalThis, 'IntersectionObserver', FakeObserver)

    const requests = mockFetch((url) => {
      if (url.searchParams.get('cursor') === 'c1') {
        return jsonResponse(page([thread('t2')]))
      }

      return jsonResponse(page([thread('t1')], 'c1'))
    })

    renderList()

    await screen.findByText('Subject t1')

    notify([{ isIntersecting: true }])

    await screen.findByText('Subject t2')

    expect(requests.length).toEqual(2)
  })

  it('requests the search text after a 300 ms pause and keeps it in the URL', async () => {
    const requests = mockFetch(() => jsonResponse(page([thread('t1')])))

    renderList()

    await screen.findByText('Subject t1')
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search mail' }), 'payout')

    expect(requests.length).toEqual(1)

    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(requests.length).toEqual(1)

    await waitFor(() => {
      expect(requests.at(-1)?.searchParams.get('search')).toEqual('payout')
    })

    expect(requests.length).toEqual(2)
    expect(screen.getByTestId('location').textContent).toEqual(
      '/hello@acme.dev?q=payout'
    )
  })

  it('does not search for a lone space', async () => {
    const requests = mockFetch(() => jsonResponse(page([thread('t1')])))

    renderList()

    await screen.findByText('Subject t1')
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search mail' }), ' ')
    await new Promise((resolve) => setTimeout(resolve, 400))

    expect(requests.length).toEqual(1)
    expect(screen.getByTestId('location').textContent).toEqual('/hello@acme.dev')
  })

  it('clears the search box when the URL loses its search text', async () => {
    mockFetch(() => jsonResponse(page([thread('t1')])))

    renderWithProviders(
      <>
        <Link to="/hello@acme.dev">Open again</Link>
        <Routes>
          <Route
            element={<ThreadList address="hello@acme.dev" />}
            path="/:address"
          />
        </Routes>
      </>,
      '/hello@acme.dev?q=payout'
    )

    await screen.findByText('Subject t1')
    await userEvent.click(screen.getByRole('link', { name: 'Open again' }))

    await waitFor(() => {
      expect(
        (screen.getByRole('searchbox', { name: 'Search mail' }) as HTMLInputElement).value
      ).toEqual('')
    })

    await new Promise((resolve) => setTimeout(resolve, 400))

    expect(
      (screen.getByRole('searchbox', { name: 'Search mail' }) as HTMLInputElement).value
    ).toEqual('')
  })

  it('keeps the old rows on screen while a new filter loads', async () => {
    mockFetch(async (url) => {
      if (url.searchParams.get('filter') === 'archived') {
        await new Promise((resolve) => setTimeout(resolve, 100))

        return jsonResponse(page([thread('t9')]))
      }

      return jsonResponse(page([thread('t1')]))
    })

    renderList()

    await screen.findByText('Subject t1')
    await userEvent.click(screen.getByRole('button', { name: 'Archived' }))

    expect(screen.getByText('Subject t1')).not.toBeNull()
    expect(screen.queryByLabelText('Loading mail')).toBeNull()

    await screen.findByText('Subject t9')
  })

  it('reads the filter and search text from the URL', async () => {
    const requests = mockFetch(() => jsonResponse(page([thread('t1')])))

    renderList('/hello@acme.dev?filter=unread&q=payout')

    await screen.findByText('Subject t1')

    expect(requests[0]?.searchParams.get('filter')).toEqual('unread')
    expect(requests[0]?.searchParams.get('search')).toEqual('payout')
    expect(
      (screen.getByRole('searchbox', { name: 'Search mail' }) as HTMLInputElement).value
    ).toEqual('payout')
  })

  it('requests filter=archived from the Archived filter', async () => {
    const requests = mockFetch(() => jsonResponse(page([thread('t1')])))

    renderList()

    await screen.findByText('Subject t1')
    await userEvent.click(screen.getByRole('button', { name: 'Archived' }))

    await waitFor(() => {
      expect(requests.at(-1)?.searchParams.get('filter')).toEqual('archived')
    })

    expect(screen.getByTestId('location').textContent).toEqual(
      '/hello@acme.dev?filter=archived'
    )
    expect(
      screen.getByRole('button', { name: 'Archived' }).getAttribute('aria-pressed')
    ).toEqual('true')
  })

  it('shows a message for an empty mailbox', async () => {
    mockFetch(() => jsonResponse(page([])))

    renderList()

    expect(await screen.findByText('No mail in hello@acme.dev yet.')).not.toBeNull()
  })

  it('shows a message for a search without results', async () => {
    mockFetch(() => jsonResponse(page([])))

    renderList('/hello@acme.dev?q=payout')

    expect(await screen.findByText('No mail matches "payout".')).not.toBeNull()
  })

  it('shows the message of a failed request and retries', async () => {
    let failing = true

    mockFetch(() => {
      if (failing) {
        return jsonResponse({ message: 'Something went wrong. Try again.' }, 500)
      }

      return jsonResponse(page([thread('t1')]))
    })

    renderList()

    expect(await screen.findByText('Something went wrong. Try again.')).not.toBeNull()

    failing = false

    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))

    expect(await screen.findByText('Subject t1')).not.toBeNull()
  })

  it('shows skeleton rows while loading', () => {
    mockFetch(() => jsonResponse(page([])))

    renderList()

    expect(screen.getByLabelText('Loading mail').getAttribute('aria-busy')).toEqual(
      'true'
    )
  })
})
