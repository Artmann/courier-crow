import { afterEach, describe, expect, it, jest } from 'bun:test'
import { act, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route, Routes } from 'react-router'

import type { AppMessage } from '../api/types'
import { jsonResponse, mockFetch, renderWithProviders } from '../test-utils'
import { AppMessageView } from './app-message-view'

const originalFetch = globalThis.fetch

afterEach(() => {
  Reflect.set(globalThis, 'fetch', originalFetch)
})

function message(overrides: Partial<AppMessage> = {}): AppMessage {
  return {
    createdAt: '2020-03-01T10:42:00Z',
    failureReason: null,
    from: 'no-reply@acme.dev',
    html: '<p>Welcome, Kim</p><img src="https://tracker.example/pixel.png">',
    id: 'm1',
    idempotencyKey: 'welcome-kim',
    isBodyExpired: false,
    isOutcomeUncertain: false,
    notice: null,
    replyTo: 'hello@acme.dev',
    sentAt: '2020-03-01T10:42:01Z',
    state: 'sent',
    subject: 'Welcome',
    templateName: 'welcome',
    text: 'Welcome, Kim',
    to: 'kim@example.com',
    ...overrides
  }
}

function renderView(body: AppMessage) {
  const requests = mockFetch(() => jsonResponse(body))

  renderWithProviders(
    <Routes>
      <Route element={<AppMessageView />} path="/apps/:name/:id" />
    </Routes>,
    '/apps/shop/m1'
  )

  return requests
}

describe('AppMessageView', () => {
  it('shows the details and the HTML in a sandboxed frame with its images', async () => {
    const requests = renderView(message())

    expect(await screen.findByRole('heading', { name: 'Welcome' })).not.toBeNull()
    expect(requests.map((request) => request.pathname)).toEqual([
      '/api/apps/shop/messages/m1'
    ])

    const details = screen.getByRole('list', { name: 'Details' })

    expect(details.textContent).toContain('Fromno-reply@acme.dev')
    expect(details.textContent).toContain('Tokim@example.com')
    expect(details.textContent).toContain('Reply-Tohello@acme.dev')
    expect(details.textContent).toContain('Templatewelcome')
    expect(details.textContent).toContain('Idempotency keywelcome-kim')
    expect(details.textContent).toContain('StateSent')

    const frame = screen.getByTitle('Message from no-reply@acme.dev')

    expect(frame.getAttribute('sandbox')).toEqual(
      'allow-popups allow-popups-to-escape-sandbox allow-same-origin'
    )
    expect(frame.getAttribute('srcdoc')).toContain('Welcome, Kim')
    expect(frame.getAttribute('srcdoc')).toContain('tracker.example')
    expect(screen.queryByRole('button', { name: 'Show images' })).toBeNull()
  })

  it('shows the plain text in its own tab', async () => {
    renderView(message())

    await userEvent.click(await screen.findByRole('tab', { name: 'Text' }))

    expect(screen.getByRole('tab', { name: 'Text' }).getAttribute('aria-selected')).toEqual(
      'true'
    )
    expect(screen.getByRole('tabpanel').textContent).toEqual('Welcome, Kim')
    expect(screen.queryByTitle('Message from no-reply@acme.dev')).toBeNull()
  })

  it('shows the notice of a failed send', async () => {
    renderView(
      message({
        isOutcomeUncertain: true,
        notice:
          'We could not confirm that the message to kim@example.com was sent. Check with the recipient before sending it again with allowDuplicate.',
        sentAt: null,
        state: 'failed'
      })
    )

    expect((await screen.findByRole('alert')).textContent).toEqual(
      'We could not confirm that the message to kim@example.com was sent. Check with the recipient before sending it again with allowDuplicate.'
    )
    expect(screen.getByRole('list', { name: 'Details' }).textContent).toContain(
      'StateMay have been sent'
    )
  })

  it('says why a sent message was not delivered', async () => {
    renderView(
      message({
        deliveryProblems: [
          {
            detail: '550 5.1.1 User unknown',
            isPermanent: true,
            kind: 'bounced',
            occurredAt: '2020-03-01T10:43:00Z',
            recipient: 'kim@example.com'
          }
        ]
      })
    )

    expect((await screen.findByRole('note')).textContent).toEqual(
      'Not delivered to kim@example.com. The address may not exist or its server refused the mail.550 5.1.1 User unknown'
    )
    expect(screen.getByRole('list', { name: 'Details' }).textContent).toContain(
      'StateNot delivered'
    )
  })

  it('reads a message that is sending again every 30 seconds', async () => {
    jest.useFakeTimers({ now: Date.now() })

    let answer = message({ sentAt: null, state: 'queued' })
    const requests = mockFetch(() => jsonResponse(answer))
    const settle = () =>
      act(async () => {
        for (let turn = 0; turn < 30; turn += 1) {
          jest.advanceTimersByTime(1)
          await Promise.resolve()
        }
      })

    try {
      renderWithProviders(
        <Routes>
          <Route element={<AppMessageView />} path="/apps/:name/:id" />
        </Routes>,
        '/apps/shop/m1'
      )
      await settle()

      expect(screen.getByRole('list', { name: 'Details' }).textContent).toContain(
        'StateSending…'
      )

      answer = message()
      jest.advanceTimersByTime(31_000)
      await settle()

      expect(requests.length).toEqual(2)
      expect(screen.getByRole('list', { name: 'Details' }).textContent).toContain(
        'StateSent'
      )
    } finally {
      jest.useRealTimers()
    }
  })

  it('says when the content is no longer stored', async () => {
    renderView(message({ html: null, isBodyExpired: true, text: null }))

    expect(
      await screen.findByText('The content of this message is no longer stored.')
    ).not.toBeNull()
    expect(screen.queryByRole('tab')).toBeNull()
  })
})
