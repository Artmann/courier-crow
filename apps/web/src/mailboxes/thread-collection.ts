import { queryCollectionOptions } from '@tanstack/query-db-collection'
import { createCollection, useLiveQuery } from '@tanstack/react-db'
import {
  type QueryClient,
  useQuery,
  useQueryClient
} from '@tanstack/react-query'
import { useCallback, useMemo } from 'react'

import { setThreadFlags } from '../api/actions'
import { apiFetch } from '../api/client'
import { pollingIntervalInMilliseconds } from '../api/queries'
import type { Thread, ThreadFlags, ThreadPage, ThreadSummary } from '../api/types'

// The threads of every mailbox, kept in a TanStack DB collection. The list
// filters, sorts and searches what is here, and a change of a flag shows at
// once: the collection sends it to the API and takes it back when that fails.
//
// The collection is refreshed once a minute, when the reader comes back to
// the tab, and when ['threads'] is invalidated. A sync engine can take the
// place of queryCollectionOptions later; nothing outside this file knows how
// the threads get here.

// 10,000 threads. The pages are read again on every refresh.
const maxPages = 50

const threadsKey = ['threads']

type ThreadStore = ReturnType<typeof createThreadStore>

const stores = new WeakMap<QueryClient, ThreadStore>()

function createThreadStore(queryClient: QueryClient) {
  let wantedPages = 1

  async function queryFn({ signal }: { signal: AbortSignal }): Promise<ThreadPage> {
    const threads: ThreadSummary[] = []
    let nextCursor: string | null = null

    for (let page = 0; page < wantedPages; page += 1) {
      const result: ThreadPage = await fetchThreads({ cursor: nextCursor, search: '', signal })

      threads.push(...result.threads)
      nextCursor = result.nextCursor

      if (nextCursor === null) {
        break
      }
    }

    // Past the last page there is nothing to load any more.
    return { nextCursor: wantedPages === maxPages ? null : nextCursor, threads }
  }

  const collection = createCollection(
    queryCollectionOptions({
      getKey: (thread: ThreadSummary) => thread.id,
      id: 'threads',
      onUpdate: async ({ collection: { utils }, transaction }) => {
        for (const { changes, key } of transaction.mutations) {
          const flags: ThreadFlags = {
            ...(changes.isArchived === undefined ? {} : { isArchived: changes.isArchived }),
            ...(changes.isRead === undefined ? {} : { isRead: changes.isRead })
          }

          await setThreadFlags(key, flags)
          await utils.writeUpdate({ id: key, ...flags })
        }
      },
      queryClient,
      queryFn,
      queryKey: threadsKey,
      refetchInterval: pollingIntervalInMilliseconds,
      select: (page: ThreadPage) => page.threads
    })
  )

  return {
    collection,
    loadMore: () => {
      wantedPages = Math.min(wantedPages + 1, maxPages)

      return collection.utils.refetch()
    },
    queryFn
  }
}

function fetchThreads({
  cursor,
  search,
  signal
}: {
  cursor: string | null
  search: string
  signal: AbortSignal
}): Promise<ThreadPage> {
  const parameters = new URLSearchParams()

  if (cursor !== null) {
    parameters.set('cursor', cursor)
  }

  if (search !== '') {
    parameters.set('search', search)
  }

  return apiFetch<ThreadPage>(
    `/api/threads${parameters.size === 0 ? '' : `?${parameters}`}`,
    { signal }
  )
}

// One store for each query client, so one for the app and one for each test.
function threadStoreOf(queryClient: QueryClient): ThreadStore {
  const store = stores.get(queryClient) ?? createThreadStore(queryClient)

  stores.set(queryClient, store)

  return store
}

export function useThreadList() {
  const store = threadStoreOf(useQueryClient())
  const { data } = useLiveQuery(store.collection)
  // The collection fetches; this only reads how that went.
  const query = useQuery({ enabled: false, queryFn: store.queryFn, queryKey: threadsKey })
  const loadMore = useCallback(() => {
    void store.loadMore()
  }, [store])

  return {
    error: query.error,
    hasMore:
      typeof query.data?.nextCursor === 'string' && !query.isError,
    isFetching: query.isFetching,
    isLoading: query.data === undefined && !query.isError,
    loadMore,
    refetch: useCallback(() => {
      void store.collection.utils.refetch()
    }, [store]),
    threads: data
  }
}

export function useThreadSummary(id: string): ThreadSummary | undefined {
  const { threads } = useThreadList()

  return useMemo(() => threads.find((thread) => thread.id === id), [id, threads])
}

// The threads whose messages hold the words of a search, by the full-text
// search of the API. The list shows its own matches until this answers.
export function useThreadSearch(search: string): ThreadSummary[] | undefined {
  const query = useQuery({
    enabled: search !== '',
    queryFn: ({ signal }) => fetchThreads({ cursor: null, search, signal }),
    queryKey: ['thread-search', search]
  })

  return query.data?.threads
}

// Changes the flags of a thread everywhere it is held. The promise settles
// when the API has answered; it rejects, with the flags as they were, when
// the change was refused.
export function useChangeThreadFlags() {
  const queryClient = useQueryClient()

  return useCallback(
    async (id: string, flags: ThreadFlags): Promise<void> => {
      const { collection } = threadStoreOf(queryClient)
      const threadKey = ['thread', id]
      const before = queryClient.getQueryData<Thread>(threadKey)
      const patch = (change: ThreadFlags) => {
        // Keeps the time it was read at: this is not a new answer of the API.
        queryClient.setQueryData<Thread>(
          threadKey,
          (thread) => (thread === undefined ? undefined : { ...thread, ...change }),
          { updatedAt: queryClient.getQueryState(threadKey)?.dataUpdatedAt ?? 0 }
        )
      }

      patch(flags)

      try {
        if (collection.has(id)) {
          await collection
            .update(id, (thread) => {
              Object.assign(thread, flags)
            })
            .when('settled')
        } else {
          // A thread older than the ones loaded, opened from a link or a
          // search.
          await setThreadFlags(id, flags)
          void queryClient.invalidateQueries({ queryKey: ['thread-search'] })
        }
      } catch (error) {
        if (before !== undefined) {
          patch({ isArchived: before.isArchived, isRead: before.isRead })
        }

        throw error
      }

      void queryClient.invalidateQueries({ queryKey: ['me'] })
    },
    [queryClient]
  )
}
