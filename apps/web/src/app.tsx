import { Button, cn, Skeleton } from '@mailbox/ui'
import { ChevronDown, PenSquare } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import {
  Link,
  Navigate,
  Outlet,
  Route,
  Routes,
  useLocation,
  useOutlet,
  useParams
} from 'react-router'
import invariant from 'tiny-invariant'

import { useMe } from './api/queries'
import type { Me } from './api/types'
import { MailboxSwitcher } from './mailboxes/mailbox-switcher'
import { ThreadList } from './mailboxes/thread-list'
import { useUnreadTitle } from './mailboxes/use-unread-title'
import { composePath, mailboxPath } from './paths'
import { ComposePage } from './threads/compose-page'
import { ThreadView } from './threads/thread-view'

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<Shell />}>
        <Route element={<FirstMailbox />} index />

        <Route element={<MailboxRoute />} path=":address">
          <Route element={<ComposePage />} path="compose" />
          <Route element={<ThreadView />} path=":threadId" />
        </Route>
      </Route>
    </Routes>
  )
}

function FirstMailbox() {
  const me = useMe()

  invariant(me.data, 'The shell only renders routes once /api/me has loaded.')

  const first =
    me.data.mailboxes.find((mailbox) => mailbox.state === 'active') ??
    me.data.mailboxes[0]

  invariant(first, 'The shell shows a message when there are no mailboxes.')

  return <Navigate replace to={mailboxPath(first.address)} />
}

function MailboxRoute() {
  const { address } = useParams()
  const detail = useOutlet()
  const location = useLocation()
  const me = useMe()

  invariant(address, 'The route always has an address.')
  invariant(me.data, 'The shell only renders routes once /api/me has loaded.')

  // Addresses do not depend on case, as in the API. A URL written in another
  // case is replaced by the stored spelling, so everything below compares
  // equal strings.
  const mailbox = me.data.mailboxes.find(
    (candidate) => candidate.address.toLowerCase() === address.toLowerCase()
  )

  if (mailbox !== undefined && mailbox.address !== address) {
    // What follows the address: /compose, /<thread id> or nothing.
    const end = location.pathname.indexOf('/', 1)
    const rest = end === -1 ? '' : location.pathname.slice(end)

    return (
      <Navigate
        replace
        state={location.state}
        to={`${mailboxPath(mailbox.address)}${rest}${location.search}`}
      />
    )
  }

  if (mailbox === undefined) {
    return (
      <main className="flex flex-1 flex-col items-start gap-3 p-6">
        <p className="text-sm" role="alert">
          You do not have access to {address}. Ask the owner to add you to that
          mailbox in mail.config.ts.
        </p>

        <Link
          className="text-sm font-medium text-accent underline underline-offset-2"
          to="/"
        >
          Back to your mailboxes
        </Link>
      </main>
    )
  }

  return (
    <div className="flex min-h-0 flex-1">
      <section
        aria-label="Threads"
        className={cn(
          'min-h-0 w-full flex-col border-border bg-surface md:flex md:w-96 md:shrink-0 md:border-r',
          detail === null ? 'flex' : 'hidden'
        )}
      >
        <ThreadList address={address} key={address} />

        <div className="border-t border-border p-3">
          <Link
            className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground outline-none hover:bg-accent/90 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface md:min-h-9"
            to={composePath(address)}
          >
            <PenSquare aria-hidden="true" className="size-4" />
            Compose
          </Link>
        </div>
      </section>

      <main
        className={cn(
          'min-h-0 flex-1 overflow-y-auto md:block',
          detail === null ? 'hidden' : 'block'
        )}
      >
        {detail ?? (
          <p className="p-6 text-sm text-muted-foreground">
            Choose a conversation to read it.
          </p>
        )}
      </main>
    </div>
  )
}

function Shell() {
  const me = useMe({ poll: true })
  const { address } = useParams()
  const [isSwitcherOpen, setIsSwitcherOpen] = useState(false)

  useUnreadTitle(totalUnread(me.data))

  // A failed refresh keeps the data it already has, so only a first load that
  // failed replaces the app with an error.
  if (me.data === undefined) {
    if (me.isError) {
      return (
        <StatePage>
          <p className="text-sm" role="alert">
            {me.error.message}
          </p>

          <Button
            onClick={() => {
              void me.refetch()
            }}
            variant="outline"
          >
            Try again
          </Button>
        </StatePage>
      )
    }

    return <ShellSkeleton />
  }

  if (me.data.mailboxes.length === 0) {
    return (
      <StatePage>
        <p className="text-sm" role="alert">
          You do not have access to any mailbox yet. Ask the owner to add you
          in mail.config.ts.
        </p>
      </StatePage>
    )
  }

  return (
    <div className="flex h-dvh flex-col md:flex-row">
      <h1 className="sr-only">Mailbox</h1>

      <header className="border-b border-border bg-surface md:hidden">
        <button
          aria-controls="mailbox-switcher"
          aria-label={
            address === undefined
              ? 'Mailboxes'
              : `Mailboxes, current: ${address}`
          }
          aria-expanded={isSwitcherOpen}
          className="flex min-h-12 w-full items-center justify-between gap-2 px-4 text-left text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
          onClick={() => {
            setIsSwitcherOpen((open) => !open)
          }}
          type="button"
        >
          <span className="truncate">{address ?? 'Mailbox'}</span>

          <ChevronDown
            aria-hidden="true"
            className={cn('size-4 shrink-0', isSwitcherOpen && 'rotate-180')}
          />
        </button>
      </header>

      <aside
        aria-label="Mailbox sidebar"
        className={cn(
          'max-h-[60dvh] overflow-y-auto border-b border-border bg-surface md:block md:max-h-none md:w-60 md:shrink-0 md:border-r md:border-b-0',
          isSwitcherOpen ? 'block' : 'hidden'
        )}
        id="mailbox-switcher"
      >
        <p className="hidden px-4 pt-4 pb-2 text-sm font-semibold md:block">
          Mailbox
        </p>

        <MailboxSwitcher
          currentAddress={address}
          mailboxes={me.data.mailboxes}
          onNavigate={() => {
            setIsSwitcherOpen(false)
          }}
        />
      </aside>

      <Outlet />
    </div>
  )
}

function ShellSkeleton() {
  return (
    <main className="p-4">
      <h1 className="sr-only">Mailbox</h1>

      <div
        aria-busy="true"
        aria-label="Loading"
        className="flex flex-col gap-3"
        role="status"
      >
        <Skeleton className="h-6 w-1/2" />
        <Skeleton className="h-6 w-2/3" />
        <Skeleton className="h-6 w-1/3" />
      </div>
    </main>
  )
}

function StatePage({ children }: { children: ReactNode }) {
  return (
    <main className="flex flex-col items-start gap-3 p-6">
      <h1 className="sr-only">Mailbox</h1>

      {children}
    </main>
  )
}

function totalUnread(me: Me | undefined): number {
  return (me?.mailboxes ?? []).reduce(
    (total, mailbox) => total + mailbox.unreadCount,
    0
  )
}
