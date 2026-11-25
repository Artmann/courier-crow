import { Button, Dialog, Skeleton } from '@couriercrow/ui'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useCallback, useState } from 'react'

import { allowAgain } from '../api/actions'
import { useAppSuppressions } from '../api/queries'
import { LoadMore } from '../mailboxes/thread-list'
import { fullTime } from './series-state'

// The addresses that unsubscribed from an app's series, newest first. Allow
// again asks first: only the person may decide to get these mails again.
export function UnsubscribedList({ name }: { name: string }) {
  const queryClient = useQueryClient()
  const suppressions = useAppSuppressions(name)
  const { fetchNextPage } = suppressions
  const loadMore = useCallback(() => {
    void fetchNextPage()
  }, [fetchNextPage])
  const [confirming, setConfirming] = useState<string | null>(null)

  const allow = useMutation({
    mutationFn: (address: string) => allowAgain(name, address),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['app-suppressions', name] })
    }
  })

  const rows = suppressions.data?.pages.flatMap((page) => page.suppressions) ?? []
  const label = `Unsubscribed from ${name}`

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <h2 className="sr-only">{label}</h2>

      {allow.isError ? (
        <p
          className="m-4 rounded-md border border-red-300 bg-red-50 p-3 text-sm wrap-anywhere text-red-900 md:mx-6 dark:border-red-800 dark:bg-red-950 dark:text-red-100"
          role="alert"
        >
          {allow.error.message}
        </p>
      ) : null}

      {suppressions.isPending ? (
        <div aria-busy="true" aria-label="Loading the addresses" className="flex flex-col gap-3 p-4 md:px-6" role="status">
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : null}

      {suppressions.isError ? (
        <div className="flex flex-col items-start gap-3 p-4 md:px-6" role="alert">
          <p className="text-sm">{suppressions.error.message}</p>

          <Button
            onClick={() => {
              void suppressions.refetch()
            }}
            variant="outline"
          >
            Try again
          </Button>
        </div>
      ) : null}

      {suppressions.isSuccess && rows.length === 0 ? (
        <p className="p-4 text-sm text-muted-foreground md:px-6">
          Nobody has unsubscribed from the series of {name}.
        </p>
      ) : null}

      {rows.length > 0 ? (
        <ul aria-label={label}>
          {rows.map((entry) => (
            <li
              className="flex flex-col gap-2 border-b border-border px-4 py-3 sm:flex-row sm:items-center sm:gap-4 md:px-6"
              key={entry.address}
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm">{entry.address}</span>
                <span className="text-xs text-muted-foreground">
                  Unsubscribed <time dateTime={entry.createdAt}>{fullTime(entry.createdAt)}</time>
                </span>
              </span>

              <Button
                className="self-start sm:self-auto"
                disabled={allow.isPending}
                onClick={() => {
                  allow.reset()
                  setConfirming(entry.address)
                }}
                variant="outline"
              >
                Allow again
                <span className="sr-only"> {entry.address}</span>
              </Button>
            </li>
          ))}
        </ul>
      ) : null}

      {suppressions.hasNextPage ? (
        <LoadMore isLoading={suppressions.isFetchingNextPage} onLoad={loadMore} />
      ) : null}

      <Dialog
        description="Only do this if the person asked to get these mails again."
        onClose={() => {
          setConfirming(null)
        }}
        open={confirming !== null}
        title={`Allow ${confirming ?? ''} again?`}
      >
        <Button
          onClick={() => {
            setConfirming(null)
          }}
          variant="outline"
        >
          Cancel
        </Button>

        <Button
          onClick={() => {
            if (confirming !== null) {
              allow.mutate(confirming)
            }

            setConfirming(null)
          }}
        >
          Allow again
        </Button>
      </Dialog>
    </div>
  )
}
