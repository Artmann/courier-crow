import { afterEach, describe, expect, it } from 'bun:test'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router'

import type { ThreadSummary } from '../api/types'
import { AppRoutes } from '../app'
import { setShowsImages } from '../image-setting'
import { jsonResponse, mockFetch, renderWithProviders } from '../test-utils'
import { meWith, pause, serveApi, summary, thread, writes } from '../threads/test-fixtures'
import { hideToast } from '../toast'

const originalFetch = globalThis.fetch

afterEach(async () => {
  cleanup()
  hideToast()
  setShowsImages(true)
  await pause(30)
  Reflect.set(globalThis, 'fetch', originalFetch)
})

const me = meWith([
  { address: 'billing@acme.dev', state: 'active', unreadCount: 1 },
  { address: 'hello@acme.dev', state: 'active', unreadCount: 1 }
])

const threads = [
  summary({ id: 't1', isRead: false, lastMessageAt: '2020-03-03T10:00:00Z', subject: 'Pricing' }),
  summary({
    hasAttachments: true,
    id: 't2',
    lastMessageAt: '2020-03-02T10:00:00Z',
    mailbox: 'billing@acme.dev',
    messageCount: 3,
    participants: ['Acme'],
    subject: 'Invoice'
  }),
  summary({ id: 't3', isArchived: true, lastMessageAt: '2020-03-01T10:00:00Z', subject: 'Old news' })
]

function Location() {
  const { pathname, search } = useLocation()

  return <p data-testid="location">{decodeURIComponent(pathname + search)}</p>
}

function location() {
  return screen.getByTestId('location').textContent
}

function renderInbox(route = '/') {
  return renderWithProviders(
    <>
      <AppRoutes />
      <Location />
    </>,
    route
  )
}

function rows(): string[] {
  return within(screen.getByRole('region', { name: 'Threads' }))
    .queryAllByRole('listitem')
    .map((row) => row.querySelector('a > :nth-child(3)')?.textContent ?? '')
}

function serve(overrides: Parameters<typeof serveApi>[0] = {}) {
  return serveApi({ me, thread: () => thread(), threads: () => threads, ...overrides })
}

describe('The inbox', () => {
  it('lists the threads of every mailbox with who, when, how many and where', async () => {
    serve()
    renderInbox()

    const invoice = await screen.findByRole('link', { name: /Invoice/ })
    const pricing = screen.getByRole('link', { name: /Pricing/ })

    expect({
      count: within(invoice).queryByText(', 3 messages') !== null,
      href: invoice.getAttribute('href'),
      mailbox: within(invoice).queryByText('billing') !== null,
      rows: rows(),
      unread: [pricing, invoice].map((row) => within(row).queryByRole('img', { name: 'Unread' }) !== null)
    }).toEqual({
      count: true,
      href: '/billing%40acme.dev/t2',
      mailbox: true,
      rows: ['Pricing', 'Invoice'],
      unread: [true, false]
    })
  })

  it('shows the icon of the domain, or the first letter of the mailbox without one', async () => {
    serve()
    renderInbox()

    const invoice = await screen.findByRole('link', { name: /Invoice/ })
    const icon = invoice.querySelector('img')

    expect(icon?.getAttribute('src')).toEqual('/api/domains/acme.dev/icon')

    if (icon !== null) {
      fireEvent.error(icon)
    }

    expect({
      hasIcon: invoice.querySelector('img') !== null,
      letter: within(invoice).queryByText('b') !== null
    }).toEqual({ hasIcon: false, letter: true })
  })

  it('filters and sorts from the menus, keeps both in the URL and clears a filter with its chip', async () => {
    const user = userEvent.setup()

    serve()
    renderInbox()

    await screen.findByText('Invoice')
    await user.keyboard('f')
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'billing@acme.dev' }))

    expect({ location: location(), rows: rows() }).toEqual({
      location: '/?from=billing@acme.dev',
      rows: ['Invoice']
    })
    expect(screen.getByRole('heading', { name: 'Inbox' })).not.toBeNull()

    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: 'Remove filter: billing@acme.dev' }))
    await user.click(screen.getByRole('button', { name: 'Sort' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Oldest first' }))

    expect({ location: location(), rows: rows() }).toEqual({
      location: '/?sort=oldest',
      rows: ['Invoice', 'Pricing']
    })

    await user.keyboard('f')
    await user.click(screen.getByRole('menuitemradio', { name: /Archived/ }))

    expect(rows()).toEqual(['Old news'])
    expect(screen.getByRole('heading', { name: 'Archived' })).not.toBeNull()
  })

  it('shows only one mailbox with Only, whichever were chosen before', async () => {
    const user = userEvent.setup()

    serve()
    renderInbox('/?from=billing@acme.dev')

    await screen.findByText('Invoice')
    await user.keyboard('f')
    await user.click(screen.getByRole('menuitem', { name: 'Only hello@acme.dev' }))

    expect({ location: location(), rows: rows() }).toEqual({
      location: '/?from=hello@acme.dev',
      rows: ['Pricing']
    })
    expect(
      screen
        .getAllByRole('menuitemcheckbox', { name: /acme\.dev/ })
        .map((item) => item.getAttribute('aria-checked'))
    ).toEqual(['false', 'true'])
  })

  it('archives at once, goes on to the next thread and undoes it', async () => {
    const user = userEvent.setup()
    const answer = Promise.withResolvers<undefined>()
    const calls = serve({
      respond: async (call) => {
        if (call.path === '/api/threads/t2/flags') {
          await answer.promise
        }

        return undefined
      }
    })

    renderInbox('/billing@acme.dev/t2')

    await screen.findByRole('button', { name: 'Archive' })
    await waitFor(() => {
      expect(rows()).toEqual(['Pricing', 'Invoice'])
    })
    await user.keyboard('e')

    // The API has not answered yet.
    expect({ location: location(), rows: rows() }).toEqual({
      location: '/hello@acme.dev/t1',
      rows: ['Pricing']
    })

    answer.resolve(undefined)
    await user.click(await screen.findByRole('button', { name: 'Undo' }))

    await waitFor(() => {
      expect(rows()).toEqual(['Pricing', 'Invoice'])
    })
    await waitFor(() => {
      expect(
        calls.filter((call) => call.path === '/api/threads/t2/flags').map((call) => call.body)
      ).toEqual([{ isArchived: true }, { isArchived: false }])
    })
    expect(location()).toEqual('/billing@acme.dev/t2')
  })

  it('takes back a change that the API refuses, and says why', async () => {
    const user = userEvent.setup()

    serve({
      respond: (call) =>
        call.path === '/api/threads/t2/flags'
          ? jsonResponse({ message: 'The server is busy.' }, 500)
          : undefined
    })
    renderInbox('/billing@acme.dev/t2')

    await screen.findByRole('button', { name: 'Archive' })
    await waitFor(() => {
      expect(rows()).toEqual(['Pricing', 'Invoice'])
    })
    await user.keyboard('e')

    expect(await screen.findByText('The server is busy.')).not.toBeNull()
    expect(rows()).toEqual(['Pricing', 'Invoice'])
  })

  it('moves with J and K, marks what it opens read, and does nothing while typing', async () => {
    const user = userEvent.setup()
    const calls = serve({
      respond: (call) =>
        call.path === '/api/threads/t2'
          ? jsonResponse(thread({ id: 't2', mailbox: 'billing@acme.dev', subject: 'Invoice' }))
          : undefined
    })

    renderInbox()

    await screen.findByText('Invoice')

    const visited: (string | null)[] = []

    for (const key of ['j', 'j', 'k']) {
      await user.keyboard(key)
      visited.push(location())
    }

    expect(visited).toEqual(['/hello@acme.dev/t1', '/billing@acme.dev/t2', '/hello@acme.dev/t1'])
    await waitFor(() => {
      expect(writes(calls)).toEqual(['POST /api/threads/t1/flags'])
    })

    await user.type(screen.getByRole('searchbox', { name: 'Search mail' }), 'j')

    expect(location()).toEqual('/hello@acme.dev/t1')
  })

  it('searches what it has at once, and then the messages through the API', async () => {
    const user = userEvent.setup()
    const older = summary({ id: 't9', lastMessageAt: '2019-01-01T10:00:00Z', subject: 'Older' })
    const requests = mockFetch((url) => {
      if (url.pathname === '/api/me') {
        return jsonResponse(me)
      }

      return jsonResponse({
        nextCursor: null,
        threads: url.searchParams.has('search') ? [older] : threads
      })
    })

    renderInbox()

    await screen.findByText('Invoice')
    await user.type(screen.getByRole('searchbox', { name: 'Search mail' }), 'invoice')

    expect(rows()).toEqual(['Invoice'])

    await waitFor(() => {
      expect(rows()).toEqual(['Invoice', 'Older'])
    })
    expect(
      requests.map((url) => url.searchParams.get('search')).filter((search) => search !== null)
    ).toEqual(['invoice'])
  })

  it('loads older threads, and every thread when it sorts by oldest', async () => {
    const user = userEvent.setup()
    const pages: Record<string, { nextCursor: string | null; threads: ThreadSummary[] }> = {
      c1: { nextCursor: 'c2', threads: [summary({ id: 'p2', subject: 'Second page' })] },
      c2: {
        nextCursor: null,
        threads: [summary({ id: 'p3', lastMessageAt: '2018-01-01T10:00:00Z', subject: 'Third page' })]
      }
    }

    mockFetch((url) =>
      url.pathname === '/api/me'
        ? jsonResponse(me)
        : jsonResponse(
            pages[url.searchParams.get('cursor') ?? ''] ?? {
              nextCursor: 'c1',
              threads: [threads[0]]
            }
          )
    )
    renderInbox()

    await user.click(await screen.findByRole('button', { name: 'Load more' }))
    await waitFor(() => {
      expect(rows()).toEqual(['Pricing', 'Second page'])
    })

    await user.keyboard('s')
    await user.click(screen.getByRole('menuitemradio', { name: 'Oldest first' }))

    await waitFor(() => {
      expect(rows()).toEqual(['Third page', 'Second page', 'Pricing'])
    })
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
  })

  it('shows why the list could not be loaded and tries again', async () => {
    const user = userEvent.setup()
    let isBroken = true

    mockFetch((url) => {
      if (url.pathname === '/api/me') {
        return jsonResponse(me)
      }

      return isBroken
        ? jsonResponse({ message: 'The server is busy.' }, 500)
        : jsonResponse({ nextCursor: null, threads })
    })
    renderInbox()

    expect(await screen.findByText('The server is busy.')).not.toBeNull()

    isBroken = false
    await user.click(screen.getByRole('button', { name: 'Try again' }))

    expect(await screen.findByText('Invoice')).not.toBeNull()
    expect(screen.queryByText('The server is busy.')).toBeNull()
  })

  it('remembers in this browser that images are blocked', async () => {
    const user = userEvent.setup()

    serve()
    renderInbox()

    await screen.findByText('Invoice')
    await user.click(screen.getByRole('button', { name: 'Settings' }))

    const item = () => screen.getByRole('menuitemcheckbox', { name: 'Show images in mail' })

    expect(item().getAttribute('aria-checked')).toEqual('true')

    await user.click(item())

    expect(item().getAttribute('aria-checked')).toEqual('false')
    expect(window.localStorage.getItem('courier-crow:images')).toEqual('blocked')
  })

  it('finds a conversation in the command menu', async () => {
    const user = userEvent.setup()

    serve()
    renderInbox()

    await screen.findByText('Invoice')
    await user.keyboard('{Meta>}k{/Meta}')
    await user.type(screen.getByRole('combobox', { name: 'Command' }), 'acme')

    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['InvoiceAcme'])

    await user.keyboard('{Enter}')

    expect(location()).toEqual('/billing@acme.dev/t2')
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
