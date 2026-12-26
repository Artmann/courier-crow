import { afterEach, describe, expect, it } from 'bun:test'
import { cleanup, screen, within } from '@testing-library/react'

import type { ContactDetails, Thread } from '../api/types'
import { threadPath } from '../paths'
import { jsonResponse, renderWithProviders } from '../test-utils'
import { message, serveApi, thread } from './test-fixtures'
import { ThreadPanel } from './thread-panel'

const originalFetch = globalThis.fetch

afterEach(() => {
  cleanup()
  Reflect.set(globalThis, 'fetch', originalFetch)
})

const file = (id: string, filename: string) => ({
  contentType: 'application/pdf',
  filename,
  id,
  sizeInBytes: 2048
})

function renderPanel(data: Thread, details?: ContactDetails) {
  const calls = serveApi({
    respond: ({ path }) =>
      details !== undefined && path.includes('/contacts/') ? jsonResponse(details) : undefined
  })

  return { ...renderWithProviders(<ThreadPanel thread={data} />), calls }
}

const history: ContactDetails = {
  contact: {
    firstContactAt: '2019-05-06T10:00:00Z',
    name: 'Kim Lee',
    receivedCount: 12,
    sentCount: 4,
    wroteFirst: 'mailbox'
  },
  threads: ['t1', 't2', 't3', 't4', 't5', 't6', 't7'].map((id) => ({
    id,
    lastMessageAt: '2020-02-01T10:00:00Z',
    subject: id === 't2' ? '' : `About ${id}`
  }))
}

describe('ThreadPanel', () => {
  it('shows the history with who wrote last, and their other conversations', async () => {
    const { calls } = renderPanel(
      thread({
        messages: [
          message({ id: 'm1' }),
          message({ from: { address: 'kim@lee.co', name: 'Kim Lee' }, id: 'm2' }),
          message({ from: { address: 'hello@acme.dev', name: null }, id: 'm3', state: 'sent' })
        ]
      }),
      history
    )

    expect(await screen.findByRole('heading', { name: 'Kim Lee' })).not.toBeNull()
    expect(calls.map(({ path }) => path)).toContain(
      '/api/mailboxes/hello@acme.dev/contacts/kim@lee.co'
    )
    expect(screen.getByText('First mail').nextElementSibling?.textContent).toMatch(
      /2019.*You wrote first/
    )
    expect(screen.getByText('Received').nextElementSibling?.textContent).toEqual('12')
    expect(screen.getByText('Sent').nextElementSibling?.textContent).toEqual('4')

    const links = within(screen.getByRole('list')).getAllByRole('link')

    expect(links.map((link) => link.getAttribute('href'))).toEqual(
      ['t2', 't3', 't4', 't5', 't6'].map((id) => threadPath('hello@acme.dev', id))
    )
    expect(links[0]?.textContent).toContain('(no subject)')
  })

  it('is about the person written to when nobody answered', async () => {
    const { calls } = renderPanel(
      thread({ messages: [message({ state: 'sent', to: ['ana@costa.pt'] })] }),
      history
    )

    await screen.findByRole('heading', { name: 'Kim Lee' })
    expect(calls.map(({ path }) => path)).toContain(
      '/api/mailboxes/hello@acme.dev/contacts/ana@costa.pt'
    )
  })

  it('lists the attachments of a longer conversation, without those of a draft', () => {
    renderPanel(
      thread({
        messages: [
          message({ attachments: [file('a1', 'first.pdf')], id: 'm1' }),
          message({ attachments: [file('a2', 'quote.pdf')], id: 'm2', state: 'sent' }),
          message({ attachments: [file('a3', 'unsent.pdf')], id: 'm3', state: 'draft' })
        ]
      })
    )

    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
      '/api/attachments/a1',
      '/api/attachments/a2'
    ])
  })

  it('does not repeat the attachments of a single message', () => {
    renderPanel(thread({ messages: [message({ attachments: [file('a1', 'first.pdf')] })] }))

    expect(screen.queryByRole('link')).toBeNull()
  })

  it('shows nothing for a conversation that is only a draft', () => {
    const { container } = renderPanel(thread({ messages: [message({ state: 'draft' })] }))

    expect(container.childElementCount).toEqual(0)
  })
})
