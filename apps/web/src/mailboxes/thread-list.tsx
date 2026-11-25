import { Button, cn, Input, Skeleton } from '@couriercrow/ui'
import { Search } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'

import { useThreads } from '../api/queries'
import type { ThreadFilter } from '../api/types'
import { ThreadListItem } from './thread-list-item'

type ThreadListProps = {
  address: string
}

const filters: { label: string; value: ThreadFilter }[] = [
  { label: 'Inbox', value: 'open' },
  { label: 'Unread', value: 'unread' },
  { label: 'Archived', value: 'archived' }
]

const searchPauseInMilliseconds = 300

export function ThreadList({ address }: ThreadListProps) {
  const [searchParameters, setSearchParameters] = useSearchParams()
  const filter = readFilter(searchParameters.get('filter'))
  const search = searchParameters.get('q') ?? ''
  const [text, setText] = useState(search)

  const writtenSearch = useRef(search)

  const threads = useThreads(address, filter, search)
  const { fetchNextPage } = threads
  const loadMore = useCallback(() => {
    void fetchNextPage()
  }, [fetchNextPage])

  // The URL can change from outside, for example when the reader opens the
  // current mailbox again. Our own writes are skipped so typing is not undone.
  useEffect(() => {
    if (search !== writtenSearch.current) {
      setText(search)
    }

    writtenSearch.current = search
  }, [search])

  useEffect(() => {
    const value = text.trim()

    if (value === search) {
      return
    }

    const timer = setTimeout(() => {
      writtenSearch.current = value

      setSearchParameters(
        (current) => {
          const next = new URLSearchParams(current)

          if (value === '') {
            next.delete('q')
          } else {
            next.set('q', value)
          }

          return next
        },
        { replace: true }
      )
    }, searchPauseInMilliseconds)

    return () => {
      clearTimeout(timer)
    }
  }, [search, setSearchParameters, text])

  function chooseFilter(value: ThreadFilter) {
    setSearchParameters((current) => {
      const next = new URLSearchParams(current)

      if (value === 'open') {
        next.delete('filter')
      } else {
        next.set('filter', value)
      }

      return next
    })
  }

  const now = new Date()
  const rows = threads.data?.pages.flatMap((page) => page.threads) ?? []

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-col gap-2 border-b border-border p-3">
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />

          <Input
            aria-label="Search mail"
            className="pl-9"
            onChange={(event) => {
              setText(event.target.value)
            }}
            placeholder="Search mail"
            type="search"
            value={text}
          />
        </div>

        <div
          aria-label="Filter"
          className="flex gap-1"
          role="group"
        >
          {filters.map((item) => (
            <button
              aria-pressed={filter === item.value}
              className={cn(
                'min-h-11 flex-1 rounded-md text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-accent md:min-h-8',
                filter === item.value
                  ? 'bg-accent-soft text-accent-text'
                  : 'text-muted-foreground hover:bg-muted'
              )}
              key={item.value}
              onClick={() => {
                chooseFilter(item.value)
              }}
              type="button"
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {threads.isPending ? <LoadingRows /> : null}

        {threads.isError ? (
          <div className="flex flex-col items-start gap-3 p-4" role="alert">
            <p className="text-sm">{threads.error.message}</p>

            <Button
              onClick={() => {
                void threads.refetch()
              }}
              variant="outline"
            >
              Try again
            </Button>
          </div>
        ) : null}

        {threads.isSuccess && rows.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">
            {emptyMessage(address, filter, search)}
          </p>
        ) : null}

        {rows.length > 0 ? (
          <ul>
            {rows.map((thread) => (
              <li key={thread.id}>
                <ThreadListItem
                  address={address}
                  now={now}
                  thread={thread}
                />
              </li>
            ))}
          </ul>
        ) : null}

        {threads.hasNextPage ? (
          <LoadMore
            isLoading={threads.isFetchingNextPage}
            onLoad={loadMore}
          />
        ) : null}
      </div>
    </div>
  )
}

function emptyMessage(
  address: string,
  filter: ThreadFilter,
  search: string
): string {
  if (search !== '') {
    return `No mail matches "${search}".`
  }

  if (filter === 'unread') {
    return 'No unread mail.'
  }

  if (filter === 'archived') {
    return 'Nothing is archived.'
  }

  return `No mail in ${address} yet.`
}

function LoadingRows() {
  return (
    <div aria-busy="true" aria-label="Loading mail" role="status">
      {Array.from({ length: 8 }, (_, index) => (
        <div
          className="flex flex-col gap-2 border-b border-border px-4 py-3.5"
          key={index}
        >
          <Skeleton className="h-3.5 w-2/5" />
          <Skeleton className="h-3.5 w-4/5" />
        </div>
      ))}
    </div>
  )
}

// Loads the next page when it scrolls into view, or when pressed.
export function LoadMore({
  isLoading,
  onLoad
}: {
  isLoading: boolean
  onLoad: () => void
}) {
  const [sentinel, setSentinel] = useState<HTMLDivElement | null>(null)

  useEffect(() => {
    if (
      sentinel === null ||
      isLoading ||
      typeof IntersectionObserver === 'undefined'
    ) {
      return
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onLoad()
        }
      },
      { rootMargin: '200px' }
    )

    observer.observe(sentinel)

    return () => {
      observer.disconnect()
    }
  }, [isLoading, onLoad, sentinel])

  return (
    <div className="flex justify-center p-3" ref={setSentinel}>
      <Button disabled={isLoading} onClick={onLoad} variant="ghost">
        {isLoading ? 'Loading more' : 'Load more'}
      </Button>
    </div>
  )
}

function readFilter(value: string | null): ThreadFilter {
  return value === 'archived' || value === 'unread' ? value : 'open'
}
