import { Button, cn, Input, Skeleton } from '@couriercrow/ui'
import { Search } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'

import { useAppMessages } from '../api/queries'
import type { AppLogEntry, AppLogFilter } from '../api/types'
import { formatThreadTime } from '../mailboxes/format-thread'
import { LoadMore } from '../mailboxes/thread-list'
import { appMessagePath } from '../paths'
import { appStateLabel, appStateTone } from './app-state'

type AppLogProps = {
  name: string
}

const filters: { label: string; value: AppLogFilter }[] = [
  { label: 'All', value: 'all' },
  { label: 'Failed', value: 'failed' }
]

const searchPauseInMilliseconds = 300

// The mail one app sent: a table from md up, cards on a phone. The filter and
// the search live in the URL.
export function AppLog({ name }: AppLogProps) {
  const [searchParameters, setSearchParameters] = useSearchParams()
  const filter = readFilter(searchParameters.get('state'))
  const search = searchParameters.get('q') ?? ''
  const [text, setText] = useState(search)

  const writtenSearch = useRef(search)

  const messages = useAppMessages(name, filter, search)
  const { fetchNextPage } = messages
  const loadMore = useCallback(() => {
    void fetchNextPage()
  }, [fetchNextPage])

  // The URL can change from outside. Our own writes are skipped so typing is
  // not undone.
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

  function chooseFilter(value: AppLogFilter) {
    setSearchParameters((current) => {
      const next = new URLSearchParams(current)

      if (value === 'all') {
        next.delete('state')
      } else {
        next.set('state', value)
      }

      return next
    })
  }

  const now = new Date()
  const rows = messages.data?.pages.flatMap((page) => page.messages) ?? []
  const label = `Mail sent by ${name}`

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-col gap-3 border-b border-border p-3 md:flex-row md:items-center md:px-6 md:py-4">
        <h2 className="text-base font-semibold md:flex-1">{label}</h2>

        <div className="relative md:w-72">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />

          <Input
            aria-label="Search the log"
            className="pl-9"
            onChange={(event) => {
              setText(event.target.value)
            }}
            placeholder="Recipient or subject"
            type="search"
            value={text}
          />
        </div>

        <div aria-label="Filter" className="flex gap-1" role="group">
          {filters.map((item) => (
            <button
              aria-pressed={filter === item.value}
              className={cn(
                'min-h-11 flex-1 rounded-md px-4 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-accent md:min-h-8 md:flex-none',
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
        {messages.isPending ? <LoadingRows /> : null}

        {messages.isError ? (
          <div className="flex flex-col items-start gap-3 p-4 md:px-6" role="alert">
            <p className="text-sm">{messages.error.message}</p>

            <Button
              onClick={() => {
                void messages.refetch()
              }}
              variant="outline"
            >
              Try again
            </Button>
          </div>
        ) : null}

        {messages.isSuccess && rows.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground md:px-6">
            {emptyMessage(name, filter, search)}
          </p>
        ) : null}

        {rows.length > 0 ? (
          <>
            <ul aria-label={label} className="md:hidden">
              {rows.map((message) => (
                <li key={message.id}>
                  <LogCard message={message} name={name} now={now} />
                </li>
              ))}
            </ul>

            <table aria-label={label} className="hidden w-full text-sm md:table">
              <thead className="text-left text-xs text-muted-foreground">
                <tr className="border-b border-border">
                  <th className="px-6 py-2 font-medium" scope="col">
                    Time
                  </th>
                  <th className="px-3 py-2 font-medium" scope="col">
                    Recipient
                  </th>
                  <th className="px-3 py-2 font-medium" scope="col">
                    Subject
                  </th>
                  <th className="px-3 py-2 font-medium" scope="col">
                    Template
                  </th>
                  <th className="px-6 py-2 font-medium" scope="col">
                    State
                  </th>
                </tr>
              </thead>

              <tbody>
                {rows.map((message) => (
                  <LogRow key={message.id} message={message} name={name} now={now} />
                ))}
              </tbody>
            </table>
          </>
        ) : null}

        {messages.hasNextPage ? (
          <LoadMore isLoading={messages.isFetchingNextPage} onLoad={loadMore} />
        ) : null}
      </div>
    </div>
  )
}

function LogRow({
  message,
  name,
  now
}: {
  message: AppLogEntry
  name: string
  now: Date
}) {
  return (
    <tr className="border-b border-border hover:bg-muted">
      <td className="px-6 py-2.5 whitespace-nowrap text-muted-foreground tabular-nums">
        <time dateTime={message.createdAt}>
          {formatThreadTime(message.createdAt, { now })}
        </time>
      </td>
      <td className="max-w-56 truncate px-3 py-2.5">{message.to}</td>
      <td className="max-w-80 truncate px-3 py-2.5">
        <Link
          className="font-medium outline-none hover:underline focus-visible:underline focus-visible:ring-2 focus-visible:ring-accent"
          to={appMessagePath(name, message.id)}
        >
          {message.subject === '' ? '(no subject)' : message.subject}
        </Link>
      </td>
      <td className="max-w-40 truncate px-3 py-2.5 text-muted-foreground">
        {message.templateName}
      </td>
      <td className={cn('px-6 py-2.5 whitespace-nowrap', appStateTone(message))}>
        {appStateLabel(message)}
      </td>
    </tr>
  )
}

function LogCard({
  message,
  name,
  now
}: {
  message: AppLogEntry
  name: string
  now: Date
}) {
  return (
    <Link
      className="flex min-h-16 flex-col gap-0.5 border-b border-border px-4 py-2.5 outline-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
      to={appMessagePath(name, message.id)}
    >
      <span className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate text-sm">{message.to}</span>

        <time
          className="shrink-0 text-xs text-muted-foreground tabular-nums"
          dateTime={message.createdAt}
        >
          {formatThreadTime(message.createdAt, { now })}
        </time>
      </span>

      <span className="truncate text-sm text-muted-foreground">
        {message.subject === '' ? '(no subject)' : message.subject}
      </span>

      <span className="flex items-baseline gap-2 text-xs">
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {message.templateName}
        </span>
        <span className={cn('shrink-0 font-medium', appStateTone(message))}>
          {appStateLabel(message)}
        </span>
      </span>
    </Link>
  )
}

function emptyMessage(name: string, filter: AppLogFilter, search: string): string {
  if (search !== '') {
    return `No mail matches "${search}".`
  }

  if (filter === 'failed') {
    return 'No failed mail.'
  }

  return `${name} has not sent any mail yet. See the README for how to send from your app.`
}

function LoadingRows() {
  return (
    <div aria-busy="true" aria-label="Loading the log" role="status">
      {Array.from({ length: 8 }, (_, index) => (
        <div
          className="flex flex-col gap-2 border-b border-border px-4 py-3.5 md:px-6"
          key={index}
        >
          <Skeleton className="h-3.5 w-2/5" />
          <Skeleton className="h-3.5 w-4/5" />
        </div>
      ))}
    </div>
  )
}

function readFilter(value: string | null): AppLogFilter {
  return value === 'failed' ? 'failed' : 'all'
}
