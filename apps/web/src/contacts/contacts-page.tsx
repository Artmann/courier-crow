import { Button, cn, Input, Skeleton } from '@couriercrow/ui'
import { useMutation } from '@tanstack/react-query'
import { Download, Search } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'

import { exportContacts } from '../api/actions'
import { contactParameters, useContacts } from '../api/queries'
import type { Contact, ContactFilter, MailboxSummary } from '../api/types'
import { LoadMore } from '../mailboxes/thread-list'
import { formatThreadTime } from '../mailboxes/format-thread'
import { contactPath } from '../paths'
import { BackLink } from '../threads/thread-view'
import { statuses, statusLabel, statusTone } from './contact-status'

const defaultWaitingDays = 5
const dayChoices = [1, 2, 3, 5, 7, 10, 14, 21, 30]
const searchPauseInMilliseconds = 300

const selectClassName =
  'min-h-11 rounded-md border border-border bg-surface px-3 text-base text-foreground outline-none focus-visible:ring-2 focus-visible:ring-accent md:min-h-9 md:text-sm'

function readFilter(value: string | null): ContactFilter {
  if (value === 'replied' || value === 'waiting') {
    return value
  }

  const status = statuses.find((candidate) => value === `status:${candidate}`)

  return status === undefined ? 'all' : `status:${status}`
}

function readDays(value: string | null): number {
  const days = Number(value)

  return dayChoices.includes(days) ? days : defaultWaitingDays
}

// The contacts of a mailbox: everyone it wrote to or heard from. The filter,
// the days and the search live in the URL. A table from md up, cards on a
// phone.
export function ContactsPage({ mailbox }: { mailbox: MailboxSummary }) {
  const address = mailbox.address
  const [searchParameters, setSearchParameters] = useSearchParams()
  const filter = readFilter(searchParameters.get('filter'))
  const waitingDays = readDays(searchParameters.get('days'))
  const search = searchParameters.get('search') ?? ''
  const [text, setText] = useState(search)
  const writtenSearch = useRef(search)
  const contacts = useContacts(address, { filter, search, waitingDays })
  const { fetchNextPage } = contacts
  const loadMore = useCallback(() => {
    void fetchNextPage()
  }, [fetchNextPage])
  // The export goes through the API client, so a refused one says why here
  // instead of opening the API's answer in the tab.
  const exportCsv = useMutation({
    mutationFn: () =>
      exportContacts(address, contactParameters({ filter, search, waitingDays }))
  })

  // The URL can change from outside; our own writes are skipped so typing is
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
            next.delete('search')
          } else {
            next.set('search', value)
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

  function choose(changes: { days?: number; filter?: ContactFilter }) {
    setSearchParameters((current) => {
      const next = new URLSearchParams(current)
      const nextFilter = changes.filter ?? filter

      if (nextFilter === 'all') {
        next.delete('filter')
      } else {
        next.set('filter', nextFilter)
      }

      if (nextFilter === 'waiting') {
        next.set('days', String(changes.days ?? waitingDays))
      } else {
        next.delete('days')
      }

      // The search stays last, as it is typed.
      const typed = next.get('search')

      next.delete('search')

      if (typed !== null) {
        next.set('search', typed)
      }

      return next
    })
  }

  const rows = contacts.data?.pages.flatMap((page) => page.contacts) ?? []
  const now = new Date()

  return (
    <div className="flex min-h-full flex-col bg-background">
      <div className="border-b border-border bg-surface md:hidden">
        <BackLink address={address} />
      </div>

      <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 p-4 md:p-6">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex flex-col gap-1">
            <h1 className="text-xl font-semibold">Contacts</h1>

            <p className="text-sm text-muted-foreground">
              Everyone {address} wrote to or heard from.
            </p>
          </div>

          <Button
            aria-busy={exportCsv.isPending}
            className="min-h-11 gap-2 md:min-h-9"
            disabled={exportCsv.isPending}
            onClick={() => {
              exportCsv.mutate()
            }}
            variant="outline"
          >
            <Download aria-hidden="true" className="size-4" />
            Export CSV
          </Button>
        </div>

        {exportCsv.isError ? (
          <p className="text-sm text-red-700 dark:text-red-300" role="alert">
            {exportCsv.error.message}
          </p>
        ) : null}

        <div className="flex flex-col gap-2 md:flex-row md:items-end">
          <div className="flex flex-col gap-1">
            <label className="text-sm text-muted-foreground" htmlFor="contacts-filter">
              Show
            </label>

            <select
              className={selectClassName}
              id="contacts-filter"
              onChange={(event) => {
                choose({ filter: readFilter(event.target.value) })
              }}
              value={filter}
            >
              <option value="all">All contacts</option>
              <option value="waiting">Waiting for reply</option>
              <option value="replied">Wrote back</option>

              <optgroup label="With status">
                {statuses.map((status) => (
                  <option key={status} value={`status:${status}`}>
                    {statusLabel(status)}
                  </option>
                ))}
              </optgroup>
            </select>
          </div>

          {filter === 'waiting' ? (
            <div className="flex flex-col gap-1">
              <label className="text-sm text-muted-foreground" htmlFor="contacts-days">
                No reply for
              </label>

              <select
                className={selectClassName}
                id="contacts-days"
                onChange={(event) => {
                  choose({ days: readDays(event.target.value) })
                }}
                value={String(waitingDays)}
              >
                {dayChoices.map((days) => (
                  <option key={days} value={String(days)}>
                    {days === 1 ? '1 day' : `${days} days`}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          <div className="relative md:ml-auto md:w-72">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
            />

            <Input
              aria-label="Search contacts"
              className="pl-9"
              onChange={(event) => {
                setText(event.target.value)
              }}
              placeholder="Search names and addresses"
              type="search"
              value={text}
            />
          </div>
        </div>

        {contacts.isPending ? (
          <div aria-busy="true" aria-label="Loading the contacts" className="flex flex-col gap-3" role="status">
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        ) : null}

        {contacts.isError ? (
          <div className="flex flex-col items-start gap-3" role="alert">
            <p className="text-sm">{contacts.error.message}</p>

            <Button
              onClick={() => {
                void contacts.refetch()
              }}
              variant="outline"
            >
              Try again
            </Button>
          </div>
        ) : null}

        {contacts.isSuccess && rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {filter === 'all' && search === ''
              ? `${address} has no contacts yet. Everyone it writes to or hears from shows up here.`
              : 'No contact matches this filter.'}
          </p>
        ) : null}

        {rows.length > 0 ? (
          <>
            <ul aria-label="Contacts" className="flex flex-col gap-2 md:hidden">
              {rows.map((contact) => (
                <li key={contact.address}>
                  <Link
                    className="flex flex-col gap-1 rounded-lg border border-border bg-surface p-3 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-accent"
                    to={contactPath(address, contact.address)}
                  >
                    <span className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-sm font-semibold">
                        {contact.name ?? contact.address}
                      </span>

                      <StatusChip contact={contact} />
                    </span>

                    {contact.name === null ? null : (
                      <span className="truncate text-sm text-muted-foreground">
                        {contact.address}
                      </span>
                    )}

                    <span className="text-xs text-muted-foreground">
                      {lastMail(contact, now)}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>

            <table aria-label="Contacts" className="hidden w-full border-collapse text-sm md:table">
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted-foreground">
                  <th className="py-2 pr-3 font-medium" scope="col">Contact</th>
                  <th className="py-2 pr-3 font-medium" scope="col">Status</th>
                  <th className="py-2 pr-3 font-medium" scope="col">Last mail</th>
                  <th className="py-2 pr-3 text-right font-medium" scope="col">Sent</th>
                  <th className="py-2 text-right font-medium" scope="col">Received</th>
                </tr>
              </thead>

              <tbody>
                {rows.map((contact) => (
                  <tr className="border-b border-border" key={contact.address}>
                    <td className="max-w-80 py-2 pr-3">
                      <Link
                        className="block truncate font-medium text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                        to={contactPath(address, contact.address)}
                      >
                        {contact.name ?? contact.address}
                      </Link>

                      {contact.name === null ? null : (
                        <span className="block truncate text-muted-foreground">
                          {contact.address}
                        </span>
                      )}
                    </td>

                    <td className="py-2 pr-3">
                      <StatusChip contact={contact} />
                    </td>

                    <td className="py-2 pr-3 text-muted-foreground">{lastMail(contact, now)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{contact.sentCount}</td>
                    <td className="py-2 text-right tabular-nums">{contact.receivedCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : null}

        {contacts.hasNextPage ? (
          <LoadMore isLoading={contacts.isFetchingNextPage} onLoad={loadMore} />
        ) : null}
      </div>
    </div>
  )
}

export function StatusChip({ contact }: { contact: Contact }) {
  return (
    <span
      className={cn(
        'shrink-0 rounded-sm px-1.5 py-0.5 text-xs whitespace-nowrap',
        statusTone(contact.status)
      )}
    >
      {statusLabel(contact.status)}
    </span>
  )
}

// Who wrote last, and when.
function lastMail(contact: Contact, now: Date): string {
  const isOurs =
    contact.lastSentAt !== null &&
    (contact.lastReceivedAt === null || contact.lastSentAt > contact.lastReceivedAt)
  const time = formatThreadTime(contact.lastMessageAt, { now })

  return isOurs ? `We wrote ${time}` : `They wrote ${time}`
}
