import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import type { ReactElement } from 'react'
import { MemoryRouter } from 'react-router'

export type FetchHandler = (
  url: URL,
  init: RequestInit | undefined
) => Promise<Response> | Response

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
    status
  })
}

export function mockFetch(handler: FetchHandler): URL[] {
  const requests: URL[] = []

  const replacement = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost:3000')

    requests.push(url)

    return Promise.resolve(handler(url, init))
  }

  Reflect.set(globalThis, 'fetch', replacement)

  return requests
}

export function renderWithProviders(
  element: ReactElement,
  route = '/'
): ReturnType<typeof render> {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } }
  })

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[route]}>{element}</MemoryRouter>
    </QueryClientProvider>
  )
}
