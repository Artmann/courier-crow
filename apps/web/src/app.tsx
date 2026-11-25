import { Button, cn, Skeleton } from '@couriercrow/ui'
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
import type { MailboxSummary, Me } from './api/types'
import { AppMessageView } from './apps/app-message-view'
import { appNameOf, useAccentColor } from './branding/use-branding'
import { ContactPage } from './contacts/contact-page'
import { ContactsPage } from './contacts/contacts-page'
import { AppPage } from './apps/app-page'
import type { AppTab } from './apps/app-page'
import { EnrollmentView } from './apps/enrollment-view'
import { MailboxSwitcher } from './mailboxes/mailbox-switcher'
import type { MailboxPage } from './mailboxes/mailbox-switcher'
import { ThreadList } from './mailboxes/thread-list'
import { useUnreadTitle } from './mailboxes/use-unread-title'
import { appPath, composePath, mailboxPath } from './paths'
import { SnippetsPage } from './snippets/snippets-page'
import { ComposePage } from './threads/compose-page'
import { ThreadView } from './threads/thread-view'

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<Shell />}>
        <Route element={<FirstMailbox />} index />

        <Route element={<AppLogRoute />} path="apps/:name">
          <Route element={<AppTabRoute tab="series" />} path="series" />
          <Route element={<EnrollmentView />} path="series/:id" />
          <Route element={<AppTabRoute tab="unsubscribed" />} path="unsubscribed" />
          <Route element={<AppMessageView />} path=":id" />
        </Route>

        <Route
          element={<MailboxPageRoute page={(mailbox) => <ContactsPage mailbox={mailbox} />} />}
          path=":address/contacts"
        />

        <Route
          element={
            <MailboxPageRoute
              page={(mailbox) => <ContactPage key={mailbox.address} mailbox={mailbox} />}
            />
          }
          path=":address/contacts/:contactAddress"
        />

        <Route
          element={<MailboxPageRoute page={(mailbox) => <SnippetsPage mailbox={mailbox} />} />}
          path=":address/snippets"
        />

        <Route element={<MailboxRoute />} path=":address">
          <Route element={<ComposePage />} path="compose" />
          <Route element={<ThreadView />} path=":threadId" />
        </Route>
      </Route>
    </Routes>
  )
}

// The log of one app, or one of its messages, over the whole width: the
// table needs the room.
function AppLogRoute() {
  const { name } = useParams()
  const detail = useOutlet()

  invariant(name, 'The route always has an app name.')

  return (
    <main className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {detail ?? <AppPage key={name} name={name} tab="sent" />}
    </main>
  )
}

// The Series and Unsubscribed tabs of an app.
function AppTabRoute({ tab }: { tab: AppTab }) {
  const { name } = useParams()

  invariant(name, 'The route always has an app name.')

  return <AppPage key={name} name={name} tab={tab} />
}

// A person with mailboxes starts in the first one, a person who only views
// apps in the log of the first app.
function FirstMailbox() {
  const me = useMe()

  invariant(me.data, 'The shell only renders routes once /api/me has loaded.')

  const first =
    me.data.mailboxes.find((mailbox) => mailbox.state === 'active') ??
    me.data.mailboxes[0]

  if (first === undefined) {
    const app = [...(me.data.apps ?? [])].sort((left, right) =>
      left.name.localeCompare(right.name)
    )[0]

    invariant(app, 'The shell shows a message when there is nothing to open.')

    return <Navigate replace to={appPath(app.name)} />
  }

  return <Navigate replace to={mailboxPath(first.address)} />
}

// The address of the route checked against the person's mailboxes: the page
// of a mailbox they have, a redirect to its stored spelling, or a message
// that they have no access.
function MailboxGate({
  children
}: {
  children: (mailbox: MailboxSummary) => ReactNode
}) {
  const { address } = useParams()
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
    // What follows the address: /compose, /<thread id>, /snippets,
    // /contacts... or nothing.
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
          className="text-sm font-medium text-accent-text underline underline-offset-2"
          to="/"
        >
          Back to your mailboxes
        </Link>
      </main>
    )
  }

  return children(mailbox)
}

// A page of a mailbox over the whole width, such as its snippets.
function MailboxPageRoute({
  page
}: {
  page: (mailbox: MailboxSummary) => ReactNode
}) {
  return (
    <MailboxGate>
      {(mailbox) => (
        <main className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {page(mailbox)}
        </main>
      )}
    </MailboxGate>
  )
}

function MailboxRoute() {
  const detail = useOutlet()

  return (
    <MailboxGate>
      {({ address }) => (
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
      )}
    </MailboxGate>
  )
}

function Shell() {
  const me = useMe({ poll: true })
  const { address, name } = useParams()
  const location = useLocation()
  const [isSwitcherOpen, setIsSwitcherOpen] = useState(false)
  const current = address ?? name
  const currentPage = address === undefined ? undefined : mailboxPageOf(location.pathname)
  const appName = appNameOf(me.data)

  useUnreadTitle(totalUnread(me.data), appName)
  useAccentColor(me.data?.branding?.accentColor)

  // A failed refresh keeps the data it already has, so only a first load that
  // failed replaces the app with an error.
  if (me.data === undefined) {
    if (me.isError) {
      return (
        <StatePage appName={appName}>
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

    return <ShellSkeleton appName={appName} />
  }

  if (me.data.mailboxes.length === 0 && (me.data.apps ?? []).length === 0) {
    return (
      <StatePage appName={appName}>
        <p className="text-sm" role="alert">
          You do not have access to any mailbox yet. Ask the owner to add you
          in mail.config.ts.
        </p>
      </StatePage>
    )
  }

  return (
    <div className="flex h-dvh flex-col md:flex-row">
      <h1 className="sr-only">{appName}</h1>

      <header className="border-b border-border bg-surface md:hidden">
        <button
          aria-controls="mailbox-switcher"
          aria-label={
            current === undefined
              ? 'Mailboxes'
              : `Mailboxes, current: ${current}`
          }
          aria-expanded={isSwitcherOpen}
          className="flex min-h-12 w-full items-center justify-between gap-2 px-4 text-left text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
          onClick={() => {
            setIsSwitcherOpen((open) => !open)
          }}
          type="button"
        >
          <span className="truncate">{current ?? appName}</span>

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
        <p className="hidden truncate px-4 pt-4 pb-2 text-sm font-semibold md:block">
          {appName}
        </p>

        <MailboxSwitcher
          apps={me.data.apps ?? []}
          currentAddress={address}
          currentApp={name}
          currentPage={currentPage}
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

// /<address>/snippets is the snippets page of that mailbox; its threads and
// compose are no page of their own.
function mailboxPageOf(pathname: string): MailboxPage | undefined {
  const page = pathname.split('/')[2]

  return page === 'contacts' || page === 'snippets' ? page : undefined
}

// appName: app.branding's name once /api/me has answered, Courier Crow
// before.
function ShellSkeleton({ appName }: { appName: string }) {
  return (
    <main className="p-4">
      <h1 className="sr-only">{appName}</h1>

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

function StatePage({ appName, children }: { appName: string; children: ReactNode }) {
  return (
    <main className="flex flex-col items-start gap-3 p-6">
      <h1 className="sr-only">{appName}</h1>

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
