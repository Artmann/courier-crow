import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useMemo } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'

import { threadQuery } from '../api/queries'
import type { Thread } from '../api/types'
import { inboxPath, threadPath } from '../paths'
import { showErrorToast, showToast } from '../toast'
import { type InboxState, readInboxState, selectThreads, writeInboxState } from './inbox-state'
import { useChangeThreadFlags, useThreadList, useThreadSearch } from './thread-collection'

const prefetchStaleTimeInMilliseconds = 60_000

// The list as the URL describes it, and the ways around in it.
export function useInbox() {
  const { threadId: openId } = useParams()
  const [searchParameters, setSearchParameters] = useSearchParams()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const list = useThreadList()
  const state = useMemo(() => readInboxState(searchParameters), [searchParameters])
  const searchMatches = useThreadSearch(state.search)
  const threads = useMemo(
    () => selectThreads(list.threads, state, { openId, searchMatches }),
    [list.threads, openId, searchMatches, state]
  )

  // Links keep the view, so going back shows the same list.
  const search = writeInboxState(state).toString()

  const linkTo = (thread: { id: string; mailbox: string }) => ({
    pathname: threadPath(thread.mailbox, thread.id),
    search
  })

  const openIndex = threads.findIndex((thread) => thread.id === openId)

  return {
    changeState: useCallback(
      (change: Partial<InboxState>) => {
        setSearchParameters(
          (current) => writeInboxState({ ...readInboxState(current), ...change }, current),
          { replace: true }
        )
      },
      [setSearchParameters]
    ),
    linkTo,
    list,
    listLink: { pathname: inboxPath, search },
    // Opens the thread after the open one, or before it with -1. The first
    // one when none is open.
    move: (step: -1 | 1) => {
      const next = threads[openIndex === -1 ? 0 : openIndex + step]

      if (next !== undefined) {
        void navigate(linkTo(next))
      }
    },
    neighbour: threads[openIndex + 1] ?? (openIndex > 0 ? threads[openIndex - 1] : undefined),
    openId,
    // Reads a thread ahead, so it opens at once.
    prefetch: useCallback(
      (id: string) => {
        void queryClient.prefetchQuery({
          ...threadQuery(id),
          staleTime: prefetchStaleTimeInMilliseconds
        })
      },
      [queryClient]
    ),
    searchMatches,
    state,
    threads
  }
}

// What can be done with a thread, from the toolbar, the keyboard and the
// command menu. The change shows at once; one that is refused is taken back
// and says why.
export function useThreadActions() {
  const changeFlags = useChangeThreadFlags()
  const { linkTo, list, listLink, neighbour } = useInbox()
  const navigate = useNavigate()
  const queryClient = useQueryClient()

  function find(id: string) {
    return (
      list.threads.find((thread) => thread.id === id) ??
      queryClient.getQueryData<Thread>(['thread', id])
    )
  }

  return {
    // Archiving goes on to the next thread. Moving back to the inbox stays.
    toggleArchived: (id: string) => {
      const thread = find(id)

      if (thread === undefined) {
        return
      }

      const isArchived = !thread.isArchived

      changeFlags(id, { isArchived }).catch(showErrorToast)

      if (isArchived) {
        void navigate(neighbour === undefined ? listLink : linkTo(neighbour))
      }

      showToast({
        text: isArchived ? 'Archived' : 'Moved to inbox',
        undo: () => {
          changeFlags(id, { isArchived: !isArchived }).catch(showErrorToast)
          void navigate(linkTo(thread))
        }
      })
    },
    toggleRead: (id: string) => {
      const thread = find(id)

      if (thread !== undefined) {
        changeFlags(id, { isRead: !thread.isRead }).catch(showErrorToast)
      }
    }
  }
}
