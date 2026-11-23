import { Button, cn, Skeleton } from '@mailbox/ui'
import { ChevronDown, PenSquare } from 'lucide-react'
import { useState } from 'react'
import {
  Link,
  Navigate,
  Outlet,
  Route,
  Routes,
  useOutlet,
  useParams
} from 'react-router'
import invariant from 'tiny-invariant'

import { useMe } from './api/queries'
import type { Me } from './api/types'
import { MailboxSwitcher } from './mailboxes/mailbox-switcher'
import { ThreadList } from './mailboxes/thread-list'
import { useUnreadTitle } from './mailboxes/use-unread-title'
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

  return <Navigate replace to={`/${first.address}`} />
}

function MailboxRoute() {
  const { address } = useParams()
  const detail = useOutlet()
  const me = useMe()

  invariant(address, 'The route always has an address.')
  invariant(me.data, 'The shell only renders routes once /api/me has loaded.')

  if (!me.data.mailboxes.some((mailbox) => mailbox.address === address)) {
    return (
      <div className="flex flex-1 flex-col items-start gap-3 p-6" role="alert">
        <p className="text-sm">
          You do not have access to {address}. Ask the owner to add you to that
          mailbox in mail.config.ts.
        </p>

        <Link
          className="text-sm font-medium text-accent underline underline-offset-2"
          to="/"
        >
          Back to your mailboxes
        </Link>
      </div>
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
            to={`/${address}/compose`}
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
  const me = useMe()
  const { address } = useParams()
  const [isSwitcherOpen, setIsSwitcherOpen] = useState(false)

  useUnreadTitle(totalUnread(me.data))

  if (me.isPending) {
    return <ShellSkeleton />
  }

  if (me.isError) {
    return (
      <div className="flex flex-col items-start gap-3 p-6" role="alert">
        <p className="text-sm">{me.error.message}</p>

        <Button
          onClick={() => {
            void me.refetch()
          }}
          variant="outline"
        >
          Try again
        </Button>
      </div>
    )
  }

  if (me.data.mailboxes.length === 0) {
    return (
      <p className="p-6 text-sm" role="alert">
        You do not have access to any mailbox yet. Ask the owner to add you in
        mail.config.ts.
      </p>
    )
  }

  return (
    <div className="flex h-dvh flex-col md:flex-row">
      <header className="border-b border-border bg-surface md:hidden">
        <button
          aria-controls="mailbox-switcher"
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
    <div aria-busy="true" aria-label="Loading" className="flex flex-col gap-3 p-4" role="status">
      <Skeleton className="h-6 w-1/2" />
      <Skeleton className="h-6 w-2/3" />
      <Skeleton className="h-6 w-1/3" />
    </div>
  )
}

function totalUnread(me: Me | undefined): number {
  return (me?.mailboxes ?? []).reduce(
    (total, mailbox) => total + mailbox.unreadCount,
    0
  )
}
