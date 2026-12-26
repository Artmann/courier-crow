import { Button, cn, Skeleton } from '@couriercrow/ui'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowDownUp, ListFilter, Search, Settings, SquarePen, X } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'

import type { AppSummary, MailboxSummary, ThreadSummary } from '../api/types'
import { IconButton, IconLink } from '../icon-button'
import { setShowsImages, useShowsImages } from '../image-setting'
import { appPath } from '../paths'
import { formatParticipants, formatThreadTime } from './format-thread'
import {
  groupThreads,
  type InboxSort,
  type InboxState,
  type InboxView,
  selectThreads
} from './inbox-state'
import { ListMenu, ListMenuItem, ListMenuSeparator } from './list-menu'
import { LoadMore } from './load-more'
import type { useInbox } from './use-inbox'

export type OpenMenu = 'filter' | 'settings' | 'sort' | null

type SidebarProps = {
  apps: AppSummary[]
  composeLink: string
  currentApp: string | undefined
  inbox: ReturnType<typeof useInbox>
  mailboxes: MailboxSummary[]
  onMenuChange: (menu: OpenMenu) => void
  openMenu: OpenMenu
}

export const searchInputId = 'search-mail'

// Told apart at a glance, and away from the blue of the unread dot.
const mailboxHues = [150, 305, 65, 15, 195, 345]

const searchPauseInMilliseconds = 300

const sorts: { label: string; value: InboxSort }[] = [
  { label: 'Newest first', value: 'newest' },
  { label: 'Oldest first', value: 'oldest' },
  { label: 'Sender, A to Z', value: 'sender' }
]

export const viewLabels: Record<InboxView, string> = {
  archived: 'Archived',
  inbox: 'Inbox',
  unread: 'Unread'
}

// The one sidebar: the threads of every mailbox, with search, filters and
// sorting, and under them the apps whose mail the person may see.
export function Sidebar({
  apps,
  composeLink,
  currentApp,
  inbox,
  mailboxes,
  onMenuChange,
  openMenu
}: SidebarProps) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {mailboxes.length === 0 ? null : (
        <ThreadList
          composeLink={composeLink}
          inbox={inbox}
          mailboxes={mailboxes}
          onMenuChange={onMenuChange}
          openMenu={openMenu}
        />
      )}

      {apps.length === 0 ? null : (
        <nav
          aria-label="Sent by apps"
          className={cn(
            'max-h-[40%] shrink-0 overflow-y-auto px-2.5 pb-2.5',
            mailboxes.length === 0 ? 'max-h-none' : 'border-t border-border'
          )}
        >
          <h2 className="px-2 pt-3.5 pb-1.5 text-xs font-medium text-muted-foreground">
            Sent by apps
          </h2>

          {[...apps]
            .sort((first, second) => first.name.localeCompare(second.name))
            .map((app) => (
              <Link
                aria-current={app.name === currentApp ? 'page' : undefined}
                className="flex min-h-11 items-center rounded-[7px] px-2 text-soft outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-accent aria-[current=page]:bg-selected aria-[current=page]:text-foreground md:min-h-8"
                key={app.name}
                title={`Mail sent by ${app.name} from ${app.domain}`}
                to={appPath(app.name)}
              >
                <span className="truncate">{app.name}</span>
              </Link>
            ))}
        </nav>
      )}
    </div>
  )
}

function emptyMessage(state: InboxState, isFiltered: boolean, hasMail: boolean): string {
  if (state.search !== '') {
    return `No mail matches "${state.search}".`
  }

  if (isFiltered) {
    return 'No mail matches these filters.'
  }

  return hasMail ? 'You are all caught up.' : 'No mail yet.'
}

function localPart(address: string): string {
  return address.slice(0, address.lastIndexOf('@'))
}

function ThreadList({
  composeLink,
  inbox,
  mailboxes,
  onMenuChange,
  openMenu
}: Omit<SidebarProps, 'apps' | 'currentApp'>) {
  const { changeState, linkTo, list, openId, prefetch, searchMatches, state } = inbox
  const { error, hasMore, isFetching, isLoading, loadMore, refetch, threads } = list
  const [text, setText] = useState(state.search)
  const queryClient = useQueryClient()
  const filterButton = useRef<HTMLButtonElement>(null)
  const rows = useRef<HTMLDivElement>(null)
  const settingsButton = useRef<HTMLButtonElement>(null)
  const showsImages = useShowsImages()
  const sortButton = useRef<HTMLButtonElement>(null)
  const writtenSearch = useRef(state.search)
  const closeMenu = useCallback(() => {
    onMenuChange(null)
  }, [onMenuChange])

  // The URL can change from outside, with Back for one. Our own writes are
  // skipped so typing is not undone.
  useEffect(() => {
    if (state.search !== writtenSearch.current) {
      setText(state.search)
    }

    writtenSearch.current = state.search
  }, [state.search])

  // The list follows the typing at once. The URL, and with it the search of
  // the API, follows after a pause.
  useEffect(() => {
    const value = text.trim()

    if (value === state.search) {
      return
    }

    const timer = setTimeout(() => {
      writtenSearch.current = value
      changeState({ search: value })
    }, searchPauseInMilliseconds)

    return () => {
      clearTimeout(timer)
    }
  }, [changeState, state.search, text])

  // Oldest first and by sender are only right with every thread here.
  useEffect(() => {
    if (state.sort !== 'newest' && hasMore && !isFetching) {
      loadMore()
    }
  }, [hasMore, isFetching, loadMore, state.sort])

  useEffect(() => {
    if (openId !== undefined) {
      rows.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest' })
    }
  }, [openId])

  const shown = useMemo(() => ({ ...state, search: text.trim() }), [state, text])
  const visible = useMemo(
    () => selectThreads(threads, shown, { openId, searchMatches }),
    [openId, searchMatches, shown, threads]
  )
  const now = new Date()
  const chips = [
    ...(state.view === 'inbox'
      ? []
      : [
          {
            clear: () => {
              changeState({ view: 'inbox' })
            },
            label: viewLabels[state.view]
          }
        ]),
    ...state.mailboxes.map((mailbox) => ({
      clear: () => {
        changeState({ mailboxes: state.mailboxes.filter((other) => other !== mailbox) })
      },
      label: mailbox
    })),
    ...(state.hasAttachments
      ? [
          {
            clear: () => {
              changeState({ hasAttachments: false })
            },
            label: 'Has attachment'
          }
        ]
      : [])
  ]
  const active = mailboxes.find((mailbox) => mailbox.state === 'active')
  const hasManyDomains =
    new Set(mailboxes.map(({ address }) => address.slice(address.lastIndexOf('@')))).size > 1
  const showsMailbox = mailboxes.length > 1 && state.mailboxes.length !== 1

  function toggleMenu(menu: Exclude<OpenMenu, null>) {
    onMenuChange(openMenu === menu ? null : menu)
  }

  return (
    <section aria-label="Threads" className="flex min-h-0 flex-1 flex-col">
      <header className="relative flex h-13 shrink-0 items-center gap-0.5 pr-2.5 pl-4.5">
        <h2 className="mr-auto truncate font-semibold">{viewLabels[state.view]}</h2>

        <IconButton
          aria-expanded={openMenu === 'filter'}
          aria-haspopup="menu"
          icon={ListFilter}
          isMarked={chips.length > 0}
          label="Filter"
          onClick={() => {
            toggleMenu('filter')
          }}
          ref={filterButton}
          shortcut="f"
        />

        <IconButton
          aria-expanded={openMenu === 'sort'}
          aria-haspopup="menu"
          icon={ArrowDownUp}
          isMarked={state.sort !== 'newest'}
          label="Sort"
          onClick={() => {
            toggleMenu('sort')
          }}
          ref={sortButton}
          shortcut="s"
        />

        <IconButton
          aria-expanded={openMenu === 'settings'}
          aria-haspopup="menu"
          icon={Settings}
          label="Settings"
          onClick={() => {
            toggleMenu('settings')
          }}
          ref={settingsButton}
        />

        <IconLink icon={SquarePen} label="Compose" shortcut="c" to={composeLink} />

        {openMenu === 'filter' ? (
          <FilterMenu
            inbox={inbox}
            mailboxes={mailboxes}
            onClose={closeMenu}
            trigger={filterButton}
          />
        ) : null}

        {openMenu === 'settings' ? (
          <ListMenu label="Settings" onClose={closeMenu} trigger={settingsButton}>
            <ListMenuItem
              isChecked={showsImages}
              label="Show images in mail"
              onChoose={() => {
                setShowsImages(!showsImages)
              }}
              type="checkbox"
            />
          </ListMenu>
        ) : null}

        {openMenu === 'sort' ? (
          <ListMenu label="Sort" onClose={closeMenu} trigger={sortButton}>
            {sorts.map(({ label, value }) => (
              <ListMenuItem
                isChecked={state.sort === value}
                key={value}
                label={label}
                onChoose={() => {
                  changeState({ sort: value })
                  closeMenu()
                  sortButton.current?.focus()
                }}
                type="radio"
              />
            ))}
          </ListMenu>
        ) : null}
      </header>

      <label className="group mx-2.5 mb-1.5 flex min-h-11 shrink-0 items-center gap-2 rounded-[7px] bg-muted px-2 text-muted-foreground focus-within:shadow-[inset_0_0_0_1px_var(--edge)] md:min-h-8">
        <Search aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.5} />

        <input
          aria-label="Search mail"
          className="min-w-0 flex-1 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground md:text-sm [&::-webkit-search-cancel-button]:hidden"
          id={searchInputId}
          onChange={(event) => {
            setText(event.target.value)
          }}
          placeholder="Search"
          type="search"
          value={text}
        />

        <kbd aria-hidden="true" className="hidden font-sans text-[11px] font-medium group-focus-within:invisible md:block">
          /
        </kbd>
      </label>

      {chips.length === 0 ? null : (
        <div className="flex shrink-0 flex-wrap gap-1 px-2.5 pt-1 pb-0.5">
          {chips.map(({ clear, label }) => (
            <button
              aria-label={`Remove filter: ${label}`}
              className="inline-flex min-h-9 max-w-full items-center gap-1 rounded-md pr-1.5 pl-2 text-xs text-soft shadow-[inset_0_0_0_1px_var(--border)] outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-accent md:min-h-6"
              key={label}
              onClick={clear}
              type="button"
            >
              <span className="truncate">{label}</span>
              <X aria-hidden="true" className="size-3 shrink-0" />
            </button>
          ))}
        </div>
      )}

      <div
        className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-4 [scrollbar-width:thin]"
        ref={rows}
      >
        {isLoading ? <LoadingRows /> : null}

        {error === null ? null : (
          <div className="flex flex-col items-start gap-3 px-2 py-3.5" role="alert">
            <p>{error.message}</p>

            <Button
              onClick={() => {
                refetch()

                // The open conversation leaves its own message out while this
                // one is beside it.
                if (openId !== undefined) {
                  void queryClient.invalidateQueries({ queryKey: ['thread', openId] })
                }
              }}
              variant="outline"
            >
              Try again
            </Button>
          </div>
        )}

        {!isLoading && error === null && visible.length === 0 && !hasMore ? (
          <p className="px-2 py-3.5 text-muted-foreground">
            {emptyMessage(shown, chips.length > 0, threads.length > 0)}

            {/* From md up the space beside the list says so. */}
            {threads.length === 0 && shown.search === '' && chips.length === 0 && active ? (
              <span className="mt-1 block wrap-anywhere md:hidden">
                Send one to {active.address} to try it out.
              </span>
            ) : null}
          </p>
        ) : null}

        {groupThreads(visible, state.sort, now).map((group) => (
          <div key={group.label}>
            {group.label === null ? null : (
              <h3 className="px-2 pt-3.5 pb-1.5 text-xs font-medium text-muted-foreground">
                {group.label}
              </h3>
            )}

            <ul className="flex flex-col gap-px">
              {group.threads.map((thread) => (
                <li
                  className="[contain-intrinsic-size:auto_54px] [content-visibility:auto]"
                  key={thread.id}
                >
                  <ThreadRow
                    isOpen={thread.id === openId}
                    mailbox={
                      showsMailbox ? (
                        <MailboxLabel
                          index={mailboxes.findIndex(({ address }) => address === thread.mailbox)}
                          isRead={thread.isRead}
                          mailbox={thread.mailbox}
                          name={hasManyDomains ? thread.mailbox : localPart(thread.mailbox)}
                        />
                      ) : null
                    }
                    now={now}
                    onPrefetch={prefetch}
                    thread={thread}
                    to={linkTo(thread)}
                  />
                </li>
              ))}
            </ul>
          </div>
        ))}

        {hasMore ? <LoadMore isLoading={isFetching} onLoad={loadMore} /> : null}
      </div>
    </section>
  )
}

function FilterMenu({
  inbox,
  mailboxes,
  onClose,
  trigger
}: {
  inbox: SidebarProps['inbox']
  mailboxes: MailboxSummary[]
  onClose: () => void
  trigger: Parameters<typeof ListMenu>[0]['trigger']
}) {
  const { changeState, list, state } = inbox
  const open = list.threads.filter((thread) => !thread.isArchived)
  const counts: Record<InboxView, number> = {
    archived: list.threads.length - open.length,
    inbox: open.length,
    unread: open.filter((thread) => !thread.isRead).length
  }

  return (
    <ListMenu label="Filter" onClose={onClose} trigger={trigger}>
      {(['inbox', 'unread', 'archived'] as const).map((view) => (
        <ListMenuItem
          // A count of the threads loaded so far would be wrong.
          count={list.hasMore ? undefined : counts[view]}
          isChecked={state.view === view}
          key={view}
          label={viewLabels[view]}
          onChoose={() => {
            changeState({ view })
          }}
          type="radio"
        />
      ))}

      <ListMenuSeparator />

      <ListMenuItem
        isChecked={state.hasAttachments}
        label="Has attachment"
        onChoose={() => {
          changeState({ hasAttachments: !state.hasAttachments })
        }}
        type="checkbox"
      />

      {mailboxes.length < 2 ? null : (
        <>
          <ListMenuSeparator />

          <p className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">Mailboxes</p>

          {mailboxes.map(({ address, state: mailboxState }) => (
            <ListMenuItem
              isChecked={state.mailboxes.includes(address)}
              key={address}
              label={mailboxState === 'archived' ? `${address} (archived)` : address}
              onChoose={() => {
                changeState({
                  mailboxes: state.mailboxes.includes(address)
                    ? state.mailboxes.filter((other) => other !== address)
                    : [...state.mailboxes, address]
                })
              }}
              onChooseOnly={() => {
                changeState({ mailboxes: [address] })
              }}
              type="checkbox"
            />
          ))}
        </>
      )}
    </ListMenu>
  )
}

function LoadingRows() {
  return (
    <div
      aria-busy="true"
      aria-label="Loading mail"
      className="flex flex-col gap-px pt-3"
      role="status"
    >
      {Array.from({ length: 8 }, (_, index) => (
        <div className="flex flex-col gap-2 px-2 py-2.5" key={index}>
          <Skeleton className="h-3 w-2/5" />
          <Skeleton className="h-3 w-4/5" />
        </div>
      ))}
    </div>
  )
}

// The mailbox a thread came to, with the icon of the website of its domain. A
// domain without one gets the first letter of the mailbox. Its colour goes by
// the place of the mailbox in the person's list, so the first six all have
// their own. On read mail the icon steps back, behind the unread dots.
function MailboxLabel({
  index,
  isRead,
  mailbox,
  name
}: {
  index: number
  isRead: boolean
  mailbox: string
  name: string
}) {
  const [hasIcon, setHasIcon] = useState(true)
  const domain = mailbox.slice(mailbox.lastIndexOf('@') + 1)
  const hue = mailboxHues[Math.max(index, 0) % mailboxHues.length]

  return (
    <span className="flex max-w-36 min-w-0 items-center justify-end gap-1.5 text-xs leading-[1.6] text-muted-foreground">
      {hasIcon ? (
        // On a light tile in the dark theme too: many icons are dark and see-through.
        <img
          alt=""
          className={cn(
            'size-3.5 shrink-0 rounded-[3px] object-contain dark:bg-white/85',
            isRead && 'opacity-60'
          )}
          onError={() => {
            setHasIcon(false)
          }}
          src={`/api/domains/${encodeURIComponent(domain)}/icon`}
        />
      ) : (
        <span
          aria-hidden="true"
          className={cn(
            'flex size-3.5 shrink-0 items-center justify-center rounded-[4px] text-[9px] leading-none font-semibold uppercase',
            isRead && 'opacity-60'
          )}
          style={{
            backgroundColor: `light-dark(oklch(0.9 0.07 ${hue}), oklch(0.36 0.08 ${hue}))`,
            color: `light-dark(oklch(0.4 0.12 ${hue}), oklch(0.9 0.08 ${hue}))`
          }}
        >
          {name.slice(0, 1)}
        </span>
      )}

      <span className="truncate">{name}</span>
    </span>
  )
}

function ThreadRow({
  isOpen,
  mailbox,
  now,
  onPrefetch,
  thread,
  to
}: {
  isOpen: boolean
  // Names the mailbox, or null when the list has only one.
  mailbox: ReactNode
  now: Date
  onPrefetch: (id: string) => void
  thread: ThreadSummary
  to: ReturnType<SidebarProps['inbox']['linkTo']>
}) {
  const isUnread = !thread.isRead

  return (
    <Link
      aria-current={isOpen ? 'page' : undefined}
      className="grid cursor-default grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 rounded-[7px] p-2 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset aria-[current=page]:bg-selected"
      onPointerEnter={() => {
        onPrefetch(thread.id)
      }}
      to={to}
    >
      <span className={cn('truncate', isUnread ? 'font-semibold' : 'font-[450] text-soft')}>
        {thread.messageCount === 0 ? 'Draft' : formatParticipants(thread.participants)}

        {thread.messageCount > 1 ? (
          <span className="ml-1.5 text-xs font-normal text-muted-foreground">
            <span aria-hidden="true">{thread.messageCount}</span>
            <span className="sr-only">, {thread.messageCount} messages</span>
          </span>
        ) : null}
      </span>

      <span className="flex items-center justify-end gap-1.75 text-xs text-muted-foreground tabular-nums">
        {isUnread ? (
          <span
            aria-label="Unread"
            className="size-1.5 shrink-0 rounded-full bg-accent-text"
            role="img"
          />
        ) : null}

        <time dateTime={thread.lastMessageAt}>
          {formatThreadTime(thread.lastMessageAt, { now })}
        </time>
      </span>

      <span className={cn('truncate', !isUnread && 'text-muted-foreground')}>
        {thread.subject === '' ? '(no subject)' : thread.subject}
      </span>

      {mailbox}
    </Link>
  )
}
