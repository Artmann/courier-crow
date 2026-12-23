import { afterEach, describe, expect, it } from 'bun:test'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route, Routes, useLocation } from 'react-router'

import type {
  EnrollmentDetails,
  EnrollmentEntry,
  SuppressionEntry
} from '../api/types'
import { jsonResponse, mockFetch, renderWithProviders } from '../test-utils'
import { AppPage } from './app-page'
import { EnrollmentView } from './enrollment-view'

const originalFetch = globalThis.fetch

afterEach(() => {
  Reflect.set(globalThis, 'fetch', originalFetch)
})

function Location() {
  const location = useLocation()

  return <p data-testid="location">{location.pathname}</p>
}

function renderApp(route: string) {
  return renderWithProviders(
    <>
      <Routes>
        <Route element={<AppPage name="shop" tab="sent" />} path="/apps/:name" />
        <Route element={<AppPage name="shop" tab="series" />} path="/apps/:name/series" />
        <Route element={<EnrollmentView />} path="/apps/:name/series/:id" />
        <Route
          element={<AppPage name="shop" tab="unsubscribed" />}
          path="/apps/:name/unsubscribed"
        />
      </Routes>
      <Location />
    </>,
    route
  )
}

function enrollment(id: string, overrides: Partial<EnrollmentEntry> = {}): EnrollmentEntry {
  return {
    createdAt: '2020-03-01T10:42:00Z',
    id,
    key: `onboarding-${id}`,
    nextStepAt: '2020-03-04T10:42:00Z',
    series: 'onboarding',
    state: 'active',
    to: `${id}@example.com`,
    ...overrides
  }
}

const details: EnrollmentDetails = {
  createdAt: '2020-03-01T10:42:00Z',
  id: 'e1',
  isBodyExpired: false,
  key: 'onboarding-kim',
  series: 'onboarding',
  state: 'active',
  steps: [
    {
      dueAt: '2020-03-01T10:42:00Z',
      failureReason: null,
      html: '<p>Welcome, Kim</p><img src="https://tracker.example/pixel.png">',
      isOutcomeUncertain: false,
      notice: null,
      position: 1,
      sentAt: '2020-03-01T10:45:00Z',
      state: 'sent',
      subject: 'Welcome',
      text: 'Welcome, Kim'
    },
    {
      dueAt: '2020-03-04T10:42:00Z',
      failureReason: 'The acme.dev domain is not verified.',
      html: '',
      isOutcomeUncertain: false,
      notice:
        'This mail to kim@example.com was not sent: The acme.dev domain is not verified.. The series goes on with its next step.',
      position: 2,
      sentAt: null,
      state: 'failed',
      subject: 'Three tips',
      text: 'Tips'
    },
    {
      dueAt: '2020-03-08T10:42:00Z',
      failureReason: null,
      html: '<p>How is it going?</p>',
      isOutcomeUncertain: false,
      notice: null,
      position: 3,
      sentAt: null,
      state: 'scheduled',
      subject: 'How is it going?',
      text: 'Check-in'
    }
  ],
  to: 'kim@example.com'
}

describe('AppPage', () => {
  it('has tabs for sent mail, series and unsubscribed addresses', async () => {
    mockFetch((url) =>
      jsonResponse(
        url.pathname.endsWith('/enrollments')
          ? { enrollments: [], nextCursor: null }
          : { messages: [], nextCursor: null }
      )
    )

    renderApp('/apps/shop')

    const tabs = await screen.findByRole('navigation', { name: 'shop' })
    const links = within(tabs).getAllByRole('link')

    expect(links.map((link) => [link.textContent, link.getAttribute('aria-current')])).toEqual([
      ['Sent', 'page'],
      ['Series', null],
      ['Unsubscribed', null]
    ])

    await userEvent.click(within(tabs).getByRole('link', { name: 'Series' }))

    expect(screen.getByTestId('location').textContent).toEqual('/apps/shop/series')
  })
})

describe('Series', () => {
  it('lists enrolments with recipient, series, state and next step, as a table and as cards', async () => {
    const requests = mockFetch((url) =>
      jsonResponse(
        url.pathname.endsWith('/enrollments')
          ? {
              enrollments: [
                enrollment('kim'),
                enrollment('lee', { nextStepAt: null, state: 'unsubscribed' })
              ],
              nextCursor: null
            }
          : details
      )
    )

    renderApp('/apps/shop/series')

    const table = await screen.findByRole('table', { name: 'Series of shop' })
    const rows = within(table).getAllByRole('row')

    expect(
      within(rows[0] as HTMLElement)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent)
    ).toEqual(['Recipient', 'Series', 'State', 'Next step'])
    expect(rows.slice(1).map((row) => row.textContent)).toEqual([
      expect.stringContaining('kim@example.comonboardingActive'),
      'lee@example.comonboardingUnsubscribed—'
    ])
    expect(requests.map((request) => request.pathname)).toEqual(['/api/apps/shop/enrollments'])
    expect(within(rows[1] as HTMLElement).getByRole('link').getAttribute('href')).toEqual(
      '/apps/shop/series/kim'
    )

    const cards = screen.getByRole('list', { name: 'Series of shop' })

    expect(within(cards).getAllByRole('listitem').length).toEqual(2)

    await userEvent.click(within(table).getByRole('link', { name: 'kim@example.com' }))

    expect(screen.getByTestId('location').textContent).toEqual('/apps/shop/series/kim')
  })

  it('says when series are paused and that nothing is lost', async () => {
    mockFetch(() =>
      jsonResponse({
        enrollments: [enrollment('kim')],
        nextCursor: null,
        pause: { reason: 'API key is invalid', since: '2020-03-01T10:42:00Z' }
      })
    )

    renderApp('/apps/shop/series')

    expect((await screen.findByRole('status', { name: 'Series are paused' })).textContent).toEqual(
      'Series are paused: API key is invalid. Nothing is lost; steps go out when this is fixed.'
    )
  })

  it('says when there are no enrolments', async () => {
    mockFetch(() => jsonResponse({ enrollments: [], nextCursor: null }))

    renderApp('/apps/shop/series')

    expect(
      await screen.findByText(
        'shop has not enrolled anyone in a series yet. See the README for how to send a series.'
      )
    ).not.toBeNull()
  })
})

describe('EnrollmentView', () => {
  it('shows each step with its time, state and stored content in the sandboxed frame', async () => {
    const requests = mockFetch(() => jsonResponse(details))

    renderApp('/apps/shop/series/e1')

    expect(await screen.findByRole('heading', { name: 'onboarding' })).not.toBeNull()
    expect(requests.map((request) => request.pathname)).toEqual(['/api/apps/shop/enrollments/e1'])

    const summary = screen.getByRole('list', { name: 'Details' })

    expect(summary.textContent).toContain('Tokim@example.com')
    expect(summary.textContent).toContain('Keyonboarding-kim')
    expect(summary.textContent).toContain('StateActive')

    const steps = screen.getByRole('list', { name: 'Steps' })
    const items = within(steps).getAllByRole('listitem')

    expect(items.map((item) => within(item).getByRole('heading').textContent)).toEqual([
      '1. Welcome',
      '2. Three tips',
      '3. How is it going?'
    ])
    expect(items.map((item) => within(item).getByTestId('step-state').textContent)).toEqual([
      'Sent',
      'Failed',
      'Scheduled'
    ])
    expect(within(items[1] as HTMLElement).getByRole('alert').textContent).toEqual(
      details.steps[1]?.notice ?? ''
    )

    const frame = within(items[0] as HTMLElement).getByTitle('Step 1 of onboarding')

    expect(frame.getAttribute('sandbox')).toEqual('allow-popups allow-popups-to-escape-sandbox allow-same-origin')
    expect(frame.getAttribute('srcdoc')).toContain('Welcome, Kim')
    expect(frame.getAttribute('srcdoc')).toContain('tracker.example')

    await userEvent.click(within(items[0] as HTMLElement).getByRole('tab', { name: 'Text' }))

    expect(within(items[0] as HTMLElement).getByRole('tabpanel').textContent).toEqual(
      'Welcome, Kim'
    )
    // A step without HTML shows its text.
    expect(within(items[1] as HTMLElement).queryByRole('tab', { name: 'HTML' })).toBeNull()
    expect(within(items[1] as HTMLElement).getByRole('tabpanel').textContent).toEqual('Tips')
  })

  it('says when the content is no longer stored', async () => {
    mockFetch(() =>
      jsonResponse({
        ...details,
        isBodyExpired: true,
        state: 'finished',
        steps: details.steps.map((step) => ({ ...step, html: null, text: null }))
      })
    )

    renderApp('/apps/shop/series/e1')

    expect(
      await screen.findByText('The content of this enrolment is no longer stored.')
    ).not.toBeNull()
    expect(screen.queryByRole('tab')).toBeNull()
  })
})

describe('Unsubscribed', () => {
  const suppressions: SuppressionEntry[] = [
    { address: 'kim@example.com', createdAt: '2020-03-01T10:42:00Z', reason: 'unsubscribed' },
    { address: 'lee@example.com', createdAt: '2020-02-01T10:42:00Z', reason: 'unsubscribed' }
  ]

  it('lists unsubscribed addresses and allows one again after a confirmation', async () => {
    let listed = suppressions
    const removed: string[] = []

    mockFetch((url, init) => {
      if (init?.method === 'DELETE') {
        removed.push(url.pathname)
        listed = listed.filter((entry) => !url.pathname.endsWith(encodeURIComponent(entry.address)))

        return new Response(null, { status: 204 })
      }

      return jsonResponse({ nextCursor: null, suppressions: listed })
    })

    renderApp('/apps/shop/unsubscribed')

    const list = await screen.findByRole('list', { name: 'Unsubscribed from shop' })

    expect(within(list).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      expect.stringContaining('kim@example.com'),
      expect.stringContaining('lee@example.com')
    ])

    await userEvent.click(screen.getByRole('button', { name: 'Allow again kim@example.com' }))

    const dialog = screen.getByRole('dialog', { name: 'Allow kim@example.com again?' })

    expect(dialog.textContent).toContain(
      'Only do this if the person asked to get these mails again.'
    )

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(removed).toEqual([])

    await userEvent.click(screen.getByRole('button', { name: 'Allow again kim@example.com' }))
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Allow again' })
    )

    await waitFor(() => {
      expect(removed).toEqual(['/api/apps/shop/suppressions/kim%40example.com'])
    })
    await waitFor(() => {
      expect(
        within(screen.getByRole('list', { name: 'Unsubscribed from shop' }))
          .getAllByRole('listitem')
          .map((item) => item.textContent)
      ).toEqual([expect.stringContaining('lee@example.com')])
    })
  })

  it('shows why allowing again failed', async () => {
    mockFetch((_url, init) =>
      init?.method === 'DELETE'
        ? jsonResponse(
            {
              message:
                'You cannot view the log of shop. Ask the owner to add you to its viewers in mail.config.ts.'
            },
            403
          )
        : jsonResponse({ nextCursor: null, suppressions })
    )

    renderApp('/apps/shop/unsubscribed')

    await userEvent.click(await screen.findByRole('button', { name: 'Allow again kim@example.com' }))
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Allow again' })
    )

    expect((await screen.findByRole('alert')).textContent).toEqual(
      'You cannot view the log of shop. Ask the owner to add you to its viewers in mail.config.ts.'
    )
  })

  it('says when nobody unsubscribed', async () => {
    mockFetch(() => jsonResponse({ nextCursor: null, suppressions: [] }))

    renderApp('/apps/shop/unsubscribed')

    expect(await screen.findByText('Nobody has unsubscribed from the series of shop.')).not.toBeNull()
  })
})
