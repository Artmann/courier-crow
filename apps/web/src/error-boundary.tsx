import { Button } from '@couriercrow/ui'
import { useQueryClient } from '@tanstack/react-query'
import { Component, type ErrorInfo, type ReactNode } from 'react'

import type { Me } from './api/types'
import { appNameOf } from './branding/use-branding'

type ErrorBoundaryProps = {
  children: ReactNode
}

type ErrorBoundaryState = {
  hasFailed: boolean
}

// Keeps one broken component from turning the whole page white.
export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasFailed: true }
  }

  override state: ErrorBoundaryState = { hasFailed: false }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(error, info.componentStack)
  }

  override render(): ReactNode {
    if (!this.state.hasFailed) {
      return this.props.children
    }

    return <FailedPage />
  }
}

// Named after app.branding when /api/me answered before the failure,
// Courier Crow otherwise.
function FailedPage() {
  const appName = appNameOf(useQueryClient().getQueryData<Me>(['me']))

  return (
    <main className="flex flex-col items-start gap-3 p-6">
      <h1 className="sr-only">{appName}</h1>

      <p className="text-sm" role="alert">
        Something went wrong. Reload the page.
      </p>

      <Button
        onClick={() => {
          window.location.reload()
        }}
        variant="outline"
      >
        Reload
      </Button>
    </main>
  )
}
