import { afterEach, describe, expect, it } from 'bun:test'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router'

import { AppRoutes } from '../app'
import { jsonResponse, renderWithProviders } from '../test-utils'
import { contact, meWith, serveApi } from '../threads/test-fixtures'

const originalFetch = globalThis.fetch

afterEach(() => {
  cleanup()
  Reflect.set(globalThis, 'fetch', originalFetch)
})

const me = meWith([{ address: 'hello@acme.dev', state: 'active', unreadCount: 0 }])

function Location() {
  const location = useLocation()

  return <p data-testid="location">{`${location.pathname}${location.search}`}</p>
}

function serve() {
  const queries: string[] = []

  serveApi({ me })

  // serveApi answers everything else; the list is answered here, with the
  // query it was asked with.
  const answer = globalThis.fetch

  Reflect.set(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost:3000')

    if (url.pathname === '/api/mailboxes/hello%40acme.dev/contacts') {
      queries.push(url.search)

      const filter = url.searchParams.get('filter')

      return Promise.resolve(
        jsonResponse({
          contacts:
            filter === 'waiting'
              ? [contact({ address: 'bob@outside.com', name: null, status: 'contacted' })]
              : [contact(), contact({ address: 'bob@outside.com', name: null, status: 'contacted' })],
          nextCursor: null
        })
      )
    }

    return answer(input, init)
  })

  return queries
}

function renderPage(route = '/hello@acme.dev/contacts') {
  return renderWithProviders(
    <>
      <AppRoutes />
      <Location />
    </>,
    route
  )
}

describe('Contacts page', () => {
  it('lists the contacts of the mailbox with their status, linked to their page', async () => {
    serve()
    renderPage()

    const table = await screen.findByRole('table', { name: 'Contacts' })
    const rows = within(table).getAllByRole('row').slice(1)

    expect(rows.map((row) => within(row).getAllByRole('cell').map((cell) => cell.textContent).slice(0, 2))).toEqual([
      ['Ada Lovelaceada@outside.com', 'Replied'],
      ['bob@outside.com', 'Contacted']
    ])
    expect(within(table).getByRole('link', { name: 'Ada Lovelace' }).getAttribute('href')).toEqual(
      '/hello%40acme.dev/contacts/ada%40outside.com'
    )
  })

  it('keeps the filter, the days and the search in the URL and exports what is shown', async () => {
    const queries = serve()
    const user = userEvent.setup()

    renderPage()

    await screen.findByRole('table', { name: 'Contacts' })
    await user.selectOptions(screen.getByLabelText('Show'), 'waiting')

    const days = await screen.findByLabelText('No reply for')

    expect((days as HTMLSelectElement).value).toEqual('5')

    await user.selectOptions(days, '10')
    await user.type(screen.getByRole('searchbox', { name: 'Search contacts' }), 'bob')

    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toEqual(
        '/hello@acme.dev/contacts?filter=waiting&days=10&search=bob'
      )
    })
    await waitFor(() => {
      expect(queries.at(-1)).toEqual('?filter=waiting&waitingDays=10&search=bob')
    })
    expect(screen.getByRole('link', { name: 'Export CSV' }).getAttribute('href')).toEqual(
      '/api/mailboxes/hello%40acme.dev/contacts.csv?filter=waiting&waitingDays=10&search=bob'
    )
  })

  it('filters by status from the URL', async () => {
    const queries = serve()

    renderPage('/hello@acme.dev/contacts?filter=status%3Ainterested')

    await screen.findByRole('table', { name: 'Contacts' })

    expect((screen.getByLabelText('Show') as HTMLSelectElement).value).toEqual('status:interested')
    expect(queries).toEqual(['?filter=status%3Ainterested'])
  })
})
