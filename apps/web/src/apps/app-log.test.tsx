import { afterEach, describe, expect, it } from 'bun:test'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route, Routes, useLocation } from 'react-router'

import type { AppLogEntry, AppLogPage } from '../api/types'
import { jsonResponse, mockFetch, renderWithProviders } from '../test-utils'
import { AppLog } from './app-log'

const originalFetch = globalThis.fetch

afterEach(() => {
  Reflect.set(globalThis, 'fetch', originalFetch)
})

function entry(id: string, overrides: Partial<AppLogEntry> = {}): AppLogEntry {
  return {
    createdAt: '2020-03-01T10:42:00Z',
    id,
    isOutcomeUncertain: false,
    state: 'sent',
    subject: `Subject ${id}`,
    templateName: 'welcome',
    to: 'kim@example.com',
    ...overrides
  }
}

function page(messages: AppLogEntry[], nextCursor: string | null = null): AppLogPage {
  return { messages, nextCursor }
}

function Location() {
  const location = useLocation()

  return <p data-testid="location">{location.pathname + location.search}</p>
}

function renderLog(route = '/apps/shop') {
  return renderWithProviders(
    <>
      <Routes>
        <Route element={<AppLog name="shop" />} path="/apps/:name" />
        <Route element={<p>Details</p>} path="/apps/:name/:id" />
      </Routes>
      <Location />
    </>,
    route
  )
}

describe('AppLog', () => {
  it('shows time, recipient, subject, template and state, as a table and as cards', async () => {
    mockFetch(() =>
      jsonResponse(
        page([
          entry('m1', { subject: 'Welcome', templateName: 'welcome' }),
          entry('m2', { state: 'failed', subject: 'Receipt', templateName: 'receipt' }),
          entry('m3', {
            isOutcomeUncertain: true,
            state: 'failed',
            subject: 'Reset',
            templateName: 'reset-password'
          }),
          entry('m4', { state: 'queued', subject: 'Invite' }),
          entry('m5', { deliveryProblemKind: 'bounced' }),
          entry('m6', { deliveryProblemKind: 'complained' })
        ])
      )
    )

    renderLog()

    const table = await screen.findByRole('table', { name: 'Mail sent by shop' })
    const rows = within(table).getAllByRole('row')

    expect(
      within(rows[0] as HTMLElement)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent)
    ).toEqual(['Time', 'Recipient', 'Subject', 'Template', 'State'])
    expect(
      rows.slice(1).map((row) =>
        within(row)
          .getAllByRole('cell')
          .slice(1)
          .map((cell) => cell.textContent)
      )
    ).toEqual([
      ['kim@example.com', 'Welcome', 'welcome', 'Sent'],
      ['kim@example.com', 'Receipt', 'receipt', 'Failed'],
      ['kim@example.com', 'Reset', 'reset-password', 'May have been sent'],
      ['kim@example.com', 'Invite', 'welcome', 'Sending…'],
      ['kim@example.com', 'Subject m5', 'welcome', 'Not delivered'],
      ['kim@example.com', 'Subject m6', 'welcome', 'Marked as spam']
    ])

    const cards = within(screen.getByRole('list', { name: 'Mail sent by shop' }))

    expect(cards.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
      '/apps/shop/m1',
      '/apps/shop/m2',
      '/apps/shop/m3',
      '/apps/shop/m4',
      '/apps/shop/m5',
      '/apps/shop/m6'
    ])
  })

  it('opens a message from the table', async () => {
    mockFetch(() => jsonResponse(page([entry('m1', { subject: 'Welcome' })])))

    renderLog()

    const table = await screen.findByRole('table', { name: 'Mail sent by shop' })

    await userEvent.click(within(table).getByRole('link', { name: 'Welcome' }))

    expect(screen.getByTestId('location').textContent).toEqual('/apps/shop/m1')
  })

  it('filters to failed mail and keeps the choice in the URL', async () => {
    const requests = mockFetch(() => jsonResponse(page([])))

    renderLog()

    await userEvent.click(await screen.findByRole('button', { name: 'Failed' }))

    expect(screen.getByTestId('location').textContent).toEqual(
      '/apps/shop?state=failed'
    )
    await waitFor(() => {
      expect(requests.at(-1)?.searchParams.get('state')).toEqual('failed')
    })
    expect(
      screen.getByRole('button', { name: 'Failed' }).getAttribute('aria-pressed')
    ).toEqual('true')
    expect(await screen.findByText('No failed mail.')).not.toBeNull()
  })

  it('searches after a pause, with the search in the URL', async () => {
    const requests = mockFetch(() => jsonResponse(page([])))

    renderLog()

    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search the log' }), 'kim')

    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toEqual('/apps/shop?q=kim')
    })
    await waitFor(() => {
      expect(requests.at(-1)?.searchParams.get('search')).toEqual('kim')
    })
    expect(await screen.findByText('No mail matches "kim".')).not.toBeNull()
  })

  it('says how to start when the app has sent nothing', async () => {
    mockFetch(() => jsonResponse(page([])))

    renderLog()

    expect(
      await screen.findByText(
        'shop has not sent any mail yet. See the README for how to send from your app.'
      )
    ).not.toBeNull()
  })

  it('loads the next page with its cursor', async () => {
    const requests = mockFetch((url) =>
      jsonResponse(
        url.searchParams.get('cursor') === 'next'
          ? page([entry('m2', { subject: 'Second' })])
          : page([entry('m1', { subject: 'First' })], 'next')
      )
    )

    renderLog()

    await userEvent.click(await screen.findByRole('button', { name: 'Load more' }))

    const table = screen.getByRole('table', { name: 'Mail sent by shop' })

    await waitFor(() => {
      expect(within(table).getAllByRole('row').length).toEqual(3)
    })
    expect(requests.map((request) => request.searchParams.get('cursor'))).toEqual([
      null,
      'next'
    ])
  })

  it('shows the message of a log the person cannot read', async () => {
    mockFetch(() =>
      jsonResponse(
        {
          message:
            'You cannot view the log of shop. Ask the owner to add you to its viewers in mail.config.ts.'
        },
        403
      )
    )

    renderLog()

    expect(
      await screen.findByText(
        'You cannot view the log of shop. Ask the owner to add you to its viewers in mail.config.ts.'
      )
    ).not.toBeNull()
  })
})
