import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery
} from '@tanstack/react-query'

import { apiFetch } from './client'
import type {
  AppLogFilter,
  AppLogPage,
  AppMessage,
  ContactDetails,
  ContactFilter,
  ContactPage,
  EnrollmentDetails,
  EnrollmentPage,
  Me,
  OutreachToday,
  SnippetPage,
  SuppressionPage,
  Thread,
  ThreadFilter,
  ThreadPage
} from './types'

// Polling pauses by itself while the tab is hidden: TanStack Query does not
// refetch on an interval in the background unless asked to.
const pollingIntervalInMilliseconds = 60_000

// Every observer of a query sets up its own interval, so only the app shell
// asks for polling (`useMe({ poll: true })`). Other components read the same
// cached data without starting another timer.
export function useMe(options: { poll?: boolean } = {}) {
  return useQuery({
    ...meQuery(),
    refetchInterval: options.poll === true ? pollingIntervalInMilliseconds : false,
    refetchIntervalInBackground: false
  })
}

export function useAppMessage(name: string, id: string) {
  return useQuery({
    queryFn: ({ signal }) =>
      apiFetch<AppMessage>(
        `/api/apps/${encodeURIComponent(name)}/messages/${encodeURIComponent(id)}`,
        { signal }
      ),
    queryKey: ['app-message', name, id],
    // A message that is sending is read again until it is not. The server
    // reports a send that never finished as failed after 5 minutes.
    refetchInterval: (query) =>
      query.state.data?.state === 'queued' ? sendingIntervalInMilliseconds : false,
    refetchIntervalInBackground: false
  })
}

export function useAppMessages(
  name: string,
  filter: AppLogFilter,
  search: string
) {
  return useInfiniteQuery({
    getNextPageParam: (page: AppLogPage) => page.nextCursor ?? undefined,
    initialPageParam: null as string | null,
    placeholderData: keepPreviousData,
    queryFn: ({ pageParam, signal }) => {
      const parameters = new URLSearchParams({ state: filter })

      if (search !== '') {
        parameters.set('search', search)
      }

      if (pageParam !== null) {
        parameters.set('cursor', pageParam)
      }

      return apiFetch<AppLogPage>(
        `/api/apps/${encodeURIComponent(name)}/messages?${parameters}`,
        { signal }
      )
    },
    queryKey: ['app-messages', name, filter, search],
    refetchInterval: pollingIntervalInMilliseconds,
    refetchIntervalInBackground: false
  })
}

export function useAppEnrollments(name: string) {
  return useInfiniteQuery({
    getNextPageParam: (page: EnrollmentPage) => page.nextCursor ?? undefined,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      apiFetch<EnrollmentPage>(
        `/api/apps/${encodeURIComponent(name)}/enrollments${
          pageParam === null ? '' : `?${new URLSearchParams({ cursor: pageParam })}`
        }`,
        { signal }
      ),
    queryKey: ['app-enrollments', name],
    refetchInterval: pollingIntervalInMilliseconds,
    refetchIntervalInBackground: false
  })
}

export function useAppSuppressions(name: string) {
  return useInfiniteQuery({
    getNextPageParam: (page: SuppressionPage) => page.nextCursor ?? undefined,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      apiFetch<SuppressionPage>(
        `/api/apps/${encodeURIComponent(name)}/suppressions${
          pageParam === null ? '' : `?${new URLSearchParams({ cursor: pageParam })}`
        }`,
        { signal }
      ),
    queryKey: ['app-suppressions', name]
  })
}

export function useEnrollment(name: string, id: string) {
  return useQuery({
    queryFn: ({ signal }) =>
      apiFetch<EnrollmentDetails>(
        `/api/apps/${encodeURIComponent(name)}/enrollments/${encodeURIComponent(id)}`,
        { signal }
      ),
    queryKey: ['app-enrollment', name, id],
    refetchInterval: pollingIntervalInMilliseconds,
    refetchIntervalInBackground: false
  })
}

// The contact of an address in a mailbox. A 404 means the mailbox has no mail
// with them; the caller decides what that means.
export function contactQuery(address: string, contactAddress: string) {
  return {
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      apiFetch<ContactDetails>(
        `/api/mailboxes/${encodeURIComponent(address)}/contacts/${encodeURIComponent(contactAddress)}`,
        { signal }
      ),
    queryKey: ['contact', address, contactAddress.toLowerCase()]
  }
}

export function useContact(address: string, contactAddress: string) {
  return useQuery(contactQuery(address, contactAddress))
}

// The contacts of a mailbox, 50 a page, the latest mail first.
export function useContacts(
  address: string,
  options: { filter: ContactFilter; search: string; waitingDays: number }
) {
  return useInfiniteQuery({
    getNextPageParam: (page: ContactPage) => page.nextCursor ?? undefined,
    initialPageParam: null as string | null,
    placeholderData: keepPreviousData,
    queryFn: ({ pageParam, signal }) => {
      const parameters = contactParameters(options)

      if (pageParam !== null) {
        parameters.set('cursor', pageParam)
      }

      return apiFetch<ContactPage>(
        `/api/mailboxes/${encodeURIComponent(address)}/contacts?${parameters}`,
        { signal }
      )
    },
    queryKey: ['contacts', address, options.filter, options.search, options.waitingDays]
  })
}

// The query of a contact list or its CSV export.
export function contactParameters(options: {
  filter: ContactFilter
  search: string
  waitingDays: number
}): URLSearchParams {
  const parameters = new URLSearchParams({ filter: options.filter })

  if (options.filter === 'waiting') {
    parameters.set('waitingDays', String(options.waitingDays))
  }

  if (options.search !== '') {
    parameters.set('search', options.search)
  }

  return parameters
}

// How many new addresses the mailbox wrote to today. Only compose reads it,
// for the volume notice; a failure shows nothing.
export function useOutreachToday(address: string) {
  return useQuery({
    queryFn: ({ signal }) =>
      apiFetch<OutreachToday>(
        `/api/mailboxes/${encodeURIComponent(address)}/outreach-today`,
        { signal }
      ),
    queryKey: ['outreach-today', address],
    retry: false,
    staleTime: 60_000
  })
}

export function meQuery() {
  return {
    queryFn: ({ signal }: { signal: AbortSignal }) => apiFetch<Me>('/api/me', { signal }),
    queryKey: ['me']
  }
}

// 50 a page, by name. The search looks at names and texts.
export function useSnippets(address: string, search = '') {
  return useInfiniteQuery({
    getNextPageParam: (page: SnippetPage) => page.nextCursor ?? undefined,
    initialPageParam: null as string | null,
    placeholderData: keepPreviousData,
    queryFn: ({ pageParam, signal }) => {
      const parameters = new URLSearchParams()

      if (search !== '') {
        parameters.set('search', search)
      }

      if (pageParam !== null) {
        parameters.set('cursor', pageParam)
      }

      const query = parameters.size === 0 ? '' : `?${parameters}`

      return apiFetch<SnippetPage>(
        `/api/mailboxes/${encodeURIComponent(address)}/snippets${query}`,
        { signal }
      )
    },
    queryKey: ['snippets', address, search]
  })
}

// While a message of the thread is sending, the thread is read again this
// often, so the result, or Stop waiting for a send that never finished, shows
// without a reload.
const sendingIntervalInMilliseconds = 30_000

export function useThread(id: string) {
  return useQuery({
    queryFn: ({ signal }) =>
      apiFetch<Thread>(`/api/threads/${encodeURIComponent(id)}`, { signal }),
    queryKey: ['thread', id],
    refetchInterval: (query) =>
      query.state.data?.messages.some((message) => message.state === 'queued') ===
      true
        ? sendingIntervalInMilliseconds
        : false,
    refetchIntervalInBackground: false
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
    placeholderData: keepPreviousData,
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
