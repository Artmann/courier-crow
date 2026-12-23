import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import invariant from 'tiny-invariant'

import { AppRoutes } from './app'
import { ErrorBoundary } from './error-boundary'
import './styles.css'
import { applyStoredTheme } from './theme'

applyStoredTheme()

const container = document.getElementById('root')

invariant(container, 'The page has no #root element to render the app into.')

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1 } }
})

createRoot(container).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <ErrorBoundary>
          <AppRoutes />
        </ErrorBoundary>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>
)
