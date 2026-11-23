import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { ErrorBoundary } from './error-boundary'

const originalReload = window.location.reload

afterEach(() => {
  Reflect.set(window.location, 'reload', originalReload)
})

function Broken(): never {
  throw new Error('Broken row')
}

describe('ErrorBoundary', () => {
  it('shows its children when nothing fails', () => {
    render(
      <ErrorBoundary>
        <p>All good</p>
      </ErrorBoundary>
    )

    expect(screen.getByText('All good')).not.toBeNull()
  })

  it('shows a message and a Reload button when a child throws', async () => {
    const reload = mock(() => {})
    const log = spyOn(console, 'error').mockImplementation(() => {})

    Reflect.set(window.location, 'reload', reload)

    render(
      <ErrorBoundary>
        <Broken />
      </ErrorBoundary>
    )

    expect(screen.getByText('Something went wrong. Reload the page.')).not.toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'Reload' }))

    expect(reload).toHaveBeenCalledTimes(1)

    log.mockRestore()
  })
})
