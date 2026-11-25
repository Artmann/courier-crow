import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'

import type { Me } from './api/types'
import { ErrorBoundary } from './error-boundary'

const originalReload = window.location.reload

afterEach(() => {
  Reflect.set(window.location, 'reload', originalReload)
})

function Broken(): never {
  throw new Error('Broken row')
}

// The boundary sits inside the query client, as in main.tsx. `me` is what
// /api/me answered before the failure, if it had.
function renderBoundary(children: ReactNode, me?: Me) {
  const client = new QueryClient()

  if (me !== undefined) {
    client.setQueryData(['me'], me)
  }

  return render(
    <QueryClientProvider client={client}>
      <ErrorBoundary>{children}</ErrorBoundary>
    </QueryClientProvider>
  )
}

describe('ErrorBoundary', () => {
  it('shows its children when nothing fails', () => {
    renderBoundary(<p>All good</p>)

    expect(screen.getByText('All good')).not.toBeNull()
  })

  it('shows a message and a Reload button when a child throws', async () => {
    const reload = mock(() => {})
    const log = spyOn(console, 'error').mockImplementation(() => {})

    Reflect.set(window.location, 'reload', reload)

    renderBoundary(<Broken />)

    expect(screen.getByText('Something went wrong. Reload the page.')).not.toBeNull()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toEqual('Courier Crow')

    await userEvent.click(screen.getByRole('button', { name: 'Reload' }))

    expect(reload).toHaveBeenCalledTimes(1)

    log.mockRestore()
  })

  it('names the page after app.branding when /api/me has answered', () => {
    const log = spyOn(console, 'error').mockImplementation(() => {})

    renderBoundary(<Broken />, {
      branding: { accentColor: null, name: 'Acme Mail' },
      email: 'sam@acme.dev',
      mailboxes: [],
      name: 'Sam'
    })

    expect(screen.getByRole('heading', { level: 1 }).textContent).toEqual('Acme Mail')

    log.mockRestore()
  })
})
