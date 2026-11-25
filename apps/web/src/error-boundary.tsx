import { Button } from '@couriercrow/ui'
import { Component, type ErrorInfo, type ReactNode } from 'react'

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

    return (
      <main className="flex flex-col items-start gap-3 p-6">
        <h1 className="sr-only">Courier Crow</h1>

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
}
