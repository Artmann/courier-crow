import { Button, cn, Skeleton } from '@couriercrow/ui'
import { ChevronLeft } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import {
  Link,
  Navigate,
  Outlet,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useOutlet,
  useParams
} from 'react-router'
import invariant from 'tiny-invariant'

import { useMe } from './api/queries'
import type { Me } from './api/types'
import { AppMessageView } from './apps/app-message-view'
import { AppPage } from './apps/app-page'
import type { AppTab } from './apps/app-page'
import { EnrollmentView } from './apps/enrollment-view'
import { appNameOf, useAccentColor } from './branding/use-branding'
import { type Command, CommandMenu } from './command-menu'
import { setShowsImages, useShowsImages } from './image-setting'
import { formatParticipants } from './mailboxes/format-thread'
import { defaultInboxState, type InboxView, writeInboxState } from './mailboxes/inbox-state'
import { type OpenMenu, searchInputId, Sidebar, viewLabels } from './mailboxes/sidebar'
import { useInbox, useThreadActions } from './mailboxes/use-inbox'
import { NothingOpen } from './mailboxes/nothing-open'
import { useUnreadTitle } from './mailboxes/use-unread-title'
import { appPath, composePath, inboxPath, mailboxPath, threadPath } from './paths'
import { switchTheme } from './theme'
import { ComposePage } from './threads/compose-page'
import { focusReply, ThreadView } from './threads/thread-view'
import { Toaster } from './toast'
import { useShortcuts } from './use-shortcuts'

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<Shell />}>
        <Route element={<Home />} index />

        <Route element={<AppLogRoute />} path="apps/:name">
          <Route element={<AppTabRoute tab="series" />} path="series" />
          <Route element={<EnrollmentView />} path="series/:id" />
          <Route element={<AppTabRoute tab="unsubscribed" />} path="unsubscribed" />
          <Route element={<AppMessageView />} path=":id" />
        </Route>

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
  const me = useMe()
  const isOnlyPage = me.data?.mailboxes.length === 0 && (me.data.apps ?? []).length < 2

  invariant(name, 'The route always has an app name.')

  return (
    <main className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {isOnlyPage ? null : (
        <Link
          className="inline-flex min-h-11 w-fit shrink-0 items-center gap-1 px-3 text-soft outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset md:hidden"
          to={inboxPath}
        >
          <ChevronLeft aria-hidden="true" className="size-4" />
          Back to list
        </Link>
      )}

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

// The list is open and no conversation is. A person who only views one app
// starts in its log.
function Home() {
  const me = useMe()

  invariant(me.data, 'The shell only renders routes once /api/me has loaded.')

  const [app, ...otherApps] = me.data.apps ?? []
  const hasMailboxes = me.data.mailboxes.length > 0

  if (!hasMailboxes && app !== undefined && otherApps.length === 0) {
    return <Navigate replace to={appPath(app.name)} />
  }

  if (hasMailboxes) {
    return <NothingOpen mailboxes={me.data.mailboxes} />
  }

  return (
    <main className="flex flex-1 items-center justify-center text-muted-foreground">
      <p>No app selected</p>
    </main>
  )
}

// The address of the route checked against the person's mailboxes: the page
// of a mailbox they have, a redirect to its stored spelling, or a message
// that they have no access.
function MailboxGate({ children }: { children: ReactNode }) {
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
          className="text-sm font-medium text-accent-text underline underline-offset-2"
          to="/"
        >
          Back to your mailboxes
        </Link>
      </main>
    )
  }

  return children
}

// Compose or a conversation. The address alone is the list of that mailbox.
function MailboxRoute() {
  const { address } = useParams()
  const detail = useOutlet()

  invariant(address, 'The route always has an address.')

  return (
    <MailboxGate>
      {detail === null ? (
        <Navigate
          replace
          to={{
            pathname: inboxPath,
            search: writeInboxState({ ...defaultInboxState, mailboxes: [address] }).toString()
          }}
        />
      ) : (
        <main className="flex min-h-0 min-w-0 flex-1 flex-col">{detail}</main>
      )}
    </MailboxGate>
  )
}

function Shell() {
  const me = useMe({ poll: true })
  const appName = appNameOf(me.data)

  useUnreadTitle(totalUnread(me.data), appName)
  useAccentColor(me.data?.branding?.accentColor)

  // A failed refresh keeps the data it already has, so only a first load that
  // failed replaces the app with an error.
  if (me.data === undefined) {
    if (me.isError) {
      return (
        <StatePage appName={appName}>
          <p role="alert">{me.error.message}</p>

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
        <p role="alert">
          You do not have access to any mailbox yet. Ask the owner to add you
          in mail.config.ts.
        </p>
      </StatePage>
    )
  }

  return <Workbench appName={appName} me={me.data} />
}

// The sidebar beside what is open. On a phone the list comes first and what
// is open takes its place.
function Workbench({ appName, me }: { appName: string; me: Me }) {
  const { name } = useParams()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const inbox = useInbox()
  const { toggleArchived, toggleRead } = useThreadActions()
  const [isCommandMenuOpen, setIsCommandMenuOpen] = useState(false)
  const showsImages = useShowsImages()
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null)
  const { changeState, listLink, move, neighbour, openId, prefetch, state } = inbox
  const hasMailboxes = me.mailboxes.length > 0
  const isListOpen = pathname === inboxPath
  const neighbourId = neighbour?.id

  // The conversation that comes next is read ahead.
  useEffect(() => {
    if (openId !== undefined && neighbourId !== undefined) {
      prefetch(neighbourId)
    }
  }, [neighbourId, openId, prefetch])

  // A new message goes out from the mailbox the list is narrowed to, or else
  // from the first one that can send.
  const active = me.mailboxes.filter((mailbox) => mailbox.state === 'active')
  const composeFrom =
    active.find((mailbox) => state.mailboxes.includes(mailbox.address)) ??
    active[0] ??
    me.mailboxes[0]
  const composeLink = composeFrom === undefined ? inboxPath : composePath(composeFrom.address)

  function openList(menu: OpenMenu) {
    if (!window.matchMedia('(min-width: 48rem)').matches) {
      void navigate(listLink)
    }

    setOpenMenu(menu)
  }

  const shortcuts: Record<string, { label: string; run: () => void }> = {
    '/': {
      label: 'Search',
      run: () => {
        openList(null)
        document.getElementById(searchInputId)?.focus()
      }
    },
    c: { label: 'Compose message', run: () => void navigate(composeLink) },
    ...(openId === undefined
      ? {}
      : {
          e: {
            label: 'Archive or move to inbox',
            run: () => {
              toggleArchived(openId)
            }
          },
          r: { label: 'Reply', run: focusReply },
          u: {
            label: 'Mark read or unread',
            run: () => {
              toggleRead(openId)
            }
          }
        }),
    f: {
      label: 'Filter',
      run: () => {
        openList('filter')
      }
    },
    s: {
      label: 'Sort',
      run: () => {
        openList('sort')
      }
    }
  }

  const goTo = (view: InboxView): Command => ({
    id: `view:${view}`,
    label: `Go to ${viewLabels[view]}`,
    run: () => {
      changeState({ view })
    }
  })

  const commands: Command[] = [
    ...(hasMailboxes
      ? [
          ...Object.entries(shortcuts).map(([key, { label, run }]) => ({
            hint: key.toUpperCase(),
            id: `key:${key}`,
            label,
            run
          })),
          goTo('inbox'),
          goTo('unread'),
          goTo('archived')
        ]
      : []),
    {
      id: 'images',
      label: showsImages ? 'Block images in mail' : 'Show images in mail',
      run: () => {
        setShowsImages(!showsImages)
      }
    },
    { id: 'theme', label: 'Switch theme', run: switchTheme },
    ...(me.apps ?? []).map((app) => ({
      id: `app:${app.name}`,
      label: `Mail sent by ${app.name}`,
      run: () => void navigate(appPath(app.name))
    })),
    ...inbox.list.threads.map((thread) => ({
      hint: formatParticipants(thread.participants),
      id: `thread:${thread.id}`,
      label: thread.subject === '' ? '(no subject)' : thread.subject,
      run: () => void navigate(threadPath(thread.mailbox, thread.id))
    }))
  ]

  const next = () => {
    move(1)
  }
  const previous = () => {
    move(-1)
  }

  useShortcuts({
    ...(hasMailboxes
      ? {
          ...Object.fromEntries(Object.entries(shortcuts).map(([key, { run }]) => [key, run])),
          arrowdown: next,
          arrowup: previous,
          j: next,
          k: previous
        }
      : {}),
    'mod+k': () => {
      setIsCommandMenuOpen(true)
    }
  })

  return (
    <div className="flex h-dvh md:grid md:grid-cols-[348px_minmax(0,1fr)]">
      <h1 className="sr-only">{appName}</h1>

      <aside
        aria-label="Sidebar"
        className={cn('min-h-0 min-w-0 flex-1 md:flex', isListOpen ? 'flex' : 'hidden')}
      >
        <Sidebar
          apps={me.apps ?? []}
          composeLink={composeLink}
          currentApp={name}
          inbox={inbox}
          mailboxes={me.mailboxes}
          onMenuChange={setOpenMenu}
          openMenu={openMenu}
        />
      </aside>

      <div
        className={cn(
          'min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface md:m-2 md:ml-0 md:flex md:rounded-[10px] md:shadow-panel',
          isListOpen ? 'hidden' : 'flex'
        )}
      >
        <Outlet />
      </div>

      {isCommandMenuOpen ? (
        <CommandMenu
          commands={commands}
          onClose={() => {
            setIsCommandMenuOpen(false)
          }}
        />
      ) : null}

      <Toaster />
    </div>
  )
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
