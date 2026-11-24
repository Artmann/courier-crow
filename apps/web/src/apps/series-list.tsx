import { Button, cn, Skeleton } from '@mailbox/ui'
import { useCallback } from 'react'
import { Link } from 'react-router'

import { useAppEnrollments } from '../api/queries'
import type { EnrollmentEntry } from '../api/types'
import { formatThreadTime } from '../mailboxes/format-thread'
import { LoadMore } from '../mailboxes/thread-list'
import { enrollmentPath } from '../paths'
import { enrollmentStateLabel, enrollmentStateTone } from './series-state'

// The people an app enrolled in its series: a table from md up, cards on a
// phone. Newest first.
export function SeriesList({ name }: { name: string }) {
  const enrollments = useAppEnrollments(name)
  const { fetchNextPage } = enrollments
  const loadMore = useCallback(() => {
    void fetchNextPage()
  }, [fetchNextPage])

  const now = new Date()
  const rows = enrollments.data?.pages.flatMap((page) => page.enrollments) ?? []
  const label = `Series of ${name}`

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <h2 className="sr-only">{label}</h2>

      {enrollments.isPending ? <LoadingRows /> : null}

      {enrollments.isError ? (
        <div className="flex flex-col items-start gap-3 p-4 md:px-6" role="alert">
          <p className="text-sm">{enrollments.error.message}</p>

          <Button
            onClick={() => {
              void enrollments.refetch()
            }}
            variant="outline"
          >
            Try again
          </Button>
        </div>
      ) : null}

      {enrollments.isSuccess && rows.length === 0 ? (
        <p className="p-4 text-sm text-muted-foreground md:px-6">
          {name} has not enrolled anyone in a series yet. See the README for how to send a series.
        </p>
      ) : null}

      {rows.length > 0 ? (
        <>
          <ul aria-label={label} className="md:hidden">
            {rows.map((entry) => (
              <li key={entry.id}>
                <EnrollmentCard entry={entry} name={name} now={now} />
              </li>
            ))}
          </ul>

          <table aria-label={label} className="hidden w-full text-sm md:table">
            <thead className="text-left text-xs text-muted-foreground">
              <tr className="border-b border-border">
                <th className="px-6 py-2 font-medium" scope="col">
                  Recipient
                </th>
                <th className="px-3 py-2 font-medium" scope="col">
                  Series
                </th>
                <th className="px-3 py-2 font-medium" scope="col">
                  State
                </th>
                <th className="px-6 py-2 font-medium" scope="col">
                  Next step
                </th>
              </tr>
            </thead>

            <tbody>
              {rows.map((entry) => (
                <tr className="border-b border-border hover:bg-muted" key={entry.id}>
                  <td className="max-w-64 truncate px-6 py-2.5">
                    <Link
                      className="font-medium outline-none hover:underline focus-visible:underline focus-visible:ring-2 focus-visible:ring-accent"
                      to={enrollmentPath(name, entry.id)}
                    >
                      {entry.to}
                    </Link>
                  </td>
                  <td className="max-w-56 truncate px-3 py-2.5">{entry.series}</td>
                  <td className={cn('px-3 py-2.5 whitespace-nowrap', enrollmentStateTone(entry.state))}>
                    {enrollmentStateLabel(entry.state)}
                  </td>
                  <td className="px-6 py-2.5 whitespace-nowrap text-muted-foreground tabular-nums">
                    <NextStep entry={entry} now={now} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}

      {enrollments.hasNextPage ? (
        <LoadMore isLoading={enrollments.isFetchingNextPage} onLoad={loadMore} />
      ) : null}
    </div>
  )
}

function NextStep({ entry, now }: { entry: EnrollmentEntry; now: Date }) {
  return entry.nextStepAt === null ? (
    <span aria-label="No step left">—</span>
  ) : (
    <time dateTime={entry.nextStepAt}>{formatThreadTime(entry.nextStepAt, { now })}</time>
  )
}

function EnrollmentCard({
  entry,
  name,
  now
}: {
  entry: EnrollmentEntry
  name: string
  now: Date
}) {
  return (
    <Link
      className="flex min-h-16 flex-col gap-0.5 border-b border-border px-4 py-2.5 outline-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
      to={enrollmentPath(name, entry.id)}
    >
      <span className="truncate text-sm">{entry.to}</span>

      <span className="flex items-baseline gap-2 text-xs">
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{entry.series}</span>
        <span className={cn('shrink-0 font-medium', enrollmentStateTone(entry.state))}>
          {enrollmentStateLabel(entry.state)}
        </span>
      </span>

      {entry.nextStepAt === null ? null : (
        <span className="text-xs text-muted-foreground tabular-nums">
          Next step <NextStep entry={entry} now={now} />
        </span>
      )}
    </Link>
  )
}

function LoadingRows() {
  return (
    <div aria-busy="true" aria-label="Loading the series" role="status">
      {Array.from({ length: 6 }, (_, index) => (
        <div className="flex flex-col gap-2 border-b border-border px-4 py-3.5 md:px-6" key={index}>
          <Skeleton className="h-3.5 w-2/5" />
          <Skeleton className="h-3.5 w-4/5" />
        </div>
      ))}
    </div>
  )
}
