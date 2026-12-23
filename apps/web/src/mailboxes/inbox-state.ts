import type { ThreadSummary } from '../api/types'
import { daysAgo } from './format-thread'

export type InboxSort = 'newest' | 'oldest' | 'sender'

export type InboxView = 'archived' | 'inbox' | 'unread'

// What the list shows. It lives in the URL, so a view can be bookmarked and
// survives a reload.
export type InboxState = {
  hasAttachments: boolean
  // The mailboxes to show. All of them when empty.
  mailboxes: string[]
  search: string
  sort: InboxSort
  view: InboxView
}

type ThreadGroup = {
  // Null when the list is not sorted by time.
  label: string | null
  threads: ThreadSummary[]
}

const parameterNames = ['attachments', 'filter', 'from', 'search', 'sort']

export const defaultInboxState: InboxState = {
  hasAttachments: false,
  mailboxes: [],
  search: '',
  sort: 'newest',
  view: 'inbox'
}

export function groupThreads(
  threads: ThreadSummary[],
  sort: InboxSort,
  now: Date
): ThreadGroup[] {
  if (sort === 'sender') {
    return threads.length === 0 ? [] : [{ label: null, threads }]
  }

  const groups: ThreadGroup[] = []

  for (const thread of threads) {
    const days = daysAgo(new Date(thread.lastMessageAt), now)
    const label = days <= 0 ? 'Today' : days < 7 ? 'This week' : 'Earlier'
    const last = groups.at(-1)

    if (last?.label === label) {
      last.threads.push(thread)
    } else {
      groups.push({ label, threads: [thread] })
    }
  }

  return groups
}

export function readInboxState(parameters: URLSearchParams): InboxState {
  const filter = parameters.get('filter')
  const sort = parameters.get('sort')

  return {
    hasAttachments: parameters.get('attachments') === '1',
    mailboxes: [...new Set(parameters.getAll('from'))],
    search: parameters.get('search') ?? '',
    sort: sort === 'oldest' || sort === 'sender' ? sort : 'newest',
    view: filter === 'archived' || filter === 'unread' ? filter : 'inbox'
  }
}

// The threads the list shows, in order. `openId` is the open thread: it stays
// under Unread although opening it marked it read. `searchMatches` are the
// threads the API found for the search, which also looks in the messages.
export function selectThreads(
  threads: ThreadSummary[],
  state: InboxState,
  options: { openId?: string | undefined; searchMatches?: ThreadSummary[] | undefined } = {}
): ThreadSummary[] {
  const words = state.search.trim().toLowerCase()
  const known = new Set(threads.map((thread) => thread.id))
  const matches = words === '' ? [] : (options.searchMatches ?? [])
  const matchedIds = new Set(matches.map((thread) => thread.id))

  return [...threads, ...matches.filter((thread) => !known.has(thread.id))]
    .filter(
      (thread) =>
        isInView(thread, state.view, options.openId) &&
        (state.mailboxes.length === 0 || state.mailboxes.includes(thread.mailbox)) &&
        (!state.hasAttachments || thread.hasAttachments) &&
        (words === '' ||
          matchedIds.has(thread.id) ||
          `${thread.subject} ${thread.participants.join(' ')}`.toLowerCase().includes(words))
    )
    .sort((first, second) => {
      const newest = second.lastMessageAt.localeCompare(first.lastMessageAt)

      if (state.sort === 'sender') {
        return (
          (first.participants[0] ?? '').localeCompare(second.participants[0] ?? '') || newest
        )
      }

      return state.sort === 'oldest' ? -newest : newest
    })
}

// The parameters with the state written over them. What the list does not know
// about stays.
export function writeInboxState(
  state: InboxState,
  current: URLSearchParams = new URLSearchParams()
): URLSearchParams {
  const next = new URLSearchParams(current)

  for (const name of parameterNames) {
    next.delete(name)
  }

  if (state.view !== 'inbox') {
    next.set('filter', state.view)
  }

  for (const mailbox of state.mailboxes) {
    next.append('from', mailbox)
  }

  if (state.hasAttachments) {
    next.set('attachments', '1')
  }

  if (state.sort !== 'newest') {
    next.set('sort', state.sort)
  }

  if (state.search !== '') {
    next.set('search', state.search)
  }

  return next
}

function isInView(
  thread: ThreadSummary,
  view: InboxView,
  openId: string | undefined
): boolean {
  if (view === 'archived') {
    return thread.isArchived
  }

  return !thread.isArchived && (view === 'inbox' || !thread.isRead || thread.id === openId)
}
