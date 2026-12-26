import { afterEach, describe, expect, it } from 'bun:test'
import { cleanup, screen } from '@testing-library/react'

import { renderWithProviders } from '../test-utils'
import { serveApi, summary } from '../threads/test-fixtures'
import { NothingOpen } from './nothing-open'

const originalFetch = globalThis.fetch

afterEach(() => {
  cleanup()
  Reflect.set(globalThis, 'fetch', originalFetch)
})

describe('NothingOpen', () => {
  it('counts the unread conversations of every mailbox', async () => {
    serveApi({ threads: () => [summary()] })
    renderWithProviders(
      <NothingOpen
        mailboxes={[
          { address: 'hello@acme.dev', state: 'active', unreadCount: 2 },
          { address: 'sales@acme.dev', state: 'active', unreadCount: 1 }
        ]}
      />
    )

    expect(
      await screen.findByRole('heading', { name: '3 unread conversations' })
    ).not.toBeNull()
  })

  it('gives the addresses to send a first mail to, without archived ones', async () => {
    serveApi()
    renderWithProviders(
      <NothingOpen
        mailboxes={[
          { address: 'hello@acme.dev', state: 'active', unreadCount: 0 },
          { address: 'old@acme.dev', state: 'archived', unreadCount: 0 }
        ]}
      />
    )

    expect(
      await screen.findByRole('heading', { name: 'Ready for your first mail' })
    ).not.toBeNull()
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'hello@acme.dev'
    ])
  })
})
