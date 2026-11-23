import { useInfiniteQuery, useQuery } from '@tanstack/react-query'

import { apiFetch } from './client'
import type { Me, Thread, ThreadFilter, ThreadPage } from './types'

// Polling pauses by itself while the tab is hidden: TanStack Query does not
// refetch on an interval in the background unless asked to.
const pollingIntervalInMilliseconds = 60_000

export function useMe() {
  return useQuery({
    queryFn: ({ signal }) => apiFetch<Me>('/api/me', { signal }),
    queryKey: ['me'],
    refetchInterval: pollingIntervalInMilliseconds,
    refetchIntervalInBackground: false
  })
}

export function useThread(id: string) {
  return useQuery({
    queryFn: ({ signal }) =>
      apiFetch<Thread>(`/api/threads/${encodeURIComponent(id)}`, { signal }),
    queryKey: ['thread', id]
  })
}

export function useThreads(
  address: string,
  filter: ThreadFilter,
  search: string
) {
  return useInfiniteQuery({
    getNextPageParam: (page: ThreadPage) => page.nextCursor ?? undefined,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const parameters = new URLSearchParams({ filter })

      if (search !== '') {
        parameters.set('search', search)
      }

      if (pageParam !== null) {
        parameters.set('cursor', pageParam)
      }

      return apiFetch<ThreadPage>(
        `/api/mailboxes/${encodeURIComponent(address)}/threads?${parameters}`,
        { signal }
      )
    },
    queryKey: ['threads', address, filter, search],
    refetchInterval: pollingIntervalInMilliseconds,
    refetchIntervalInBackground: false
  })
}
