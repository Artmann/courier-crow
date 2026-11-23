import { Button, Skeleton } from '@mailbox/ui'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronLeft } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router'
import invariant from 'tiny-invariant'

import { setThreadFlags } from '../api/actions'
import { useMe, useThread } from '../api/queries'
import type { Message, OutgoingMessage, Thread } from '../api/types'
import { mailboxPath } from '../paths'
import { ComposeForm } from './compose-form'
import { replySubject, replyTarget } from './compose-helpers'
import { MessageCard } from './message-card'

// What the page that opened the thread passes along in the location state.
export type ThreadLocationState = {
  failureNotice?: { id: string; message: string }
  notice?: string
}

type Editing = { kind: 'draft'; id: string } | { kind: 'reply' }

const noticeDurationInMilliseconds = 6000

// Threads up to this size are shown with every message open. In a longer
// thread only the newest one is.
const shortThreadSize = 3

export function ThreadView() {
  const { address, threadId } = useParams()

  invariant(address, 'The route always has an address.')
  invariant(threadId, 'The route always has a thread id.')

  return <ThreadContent address={address} key={threadId} threadId={threadId} />
}

export function BackLink({ address }: { address: string }) {
  return (
    <Link
      className="inline-flex min-h-12 items-center gap-1 px-3 text-sm font-medium text-accent outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset md:hidden"
      to={mailboxPath(address)}
    >
      <ChevronLeft aria-hidden="true" className="size-4" />
      Back to {address}
    </Link>
  )
}

function defaultExpanded(thread: Thread, message: Message): boolean {
  return (
    thread.messages.length <= shortThreadSize ||
    thread.messages.at(-1)?.id === message.id
  )
}

function ThreadContent({
  address,
  threadId
}: {
  address: string
  threadId: string
}) {
  const location = useLocation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const me = useMe()
  const thread = useThread(threadId)

  const fromLocation = readLocationState(location.state)

  const [editing, setEditing] = useState<Editing | null>(null)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [failureNotices, setFailureNotices] = useState<Record<string, string>>(
    fromLocation.failureNotice === undefined
      ? {}
      : { [fromLocation.failureNotice.id]: fromLocation.failureNotice.message }
  )
  const [notice, setNotice] = useState<string | null>(
    fromLocation.notice ?? null
  )

  const hasMarkedRead = useRef(false)

  function refresh() {
    return Promise.all([
      queryClient.invalidateQueries({ queryKey: ['thread', threadId] }),
      queryClient.invalidateQueries({ queryKey: ['threads'] }),
      queryClient.invalidateQueries({ queryKey: ['me'] })
    ])
  }

  // Opening a thread marks it read once. Later refetches of the same thread
  // do not mark it again, so Mark unread is not undone.
  useEffect(() => {
    if (thread.data === undefined || thread.data.isRead || hasMarkedRead.current) {
      return
    }

    hasMarkedRead.current = true

    void setThreadFlags(threadId, { isRead: true }).then(
      () => refresh(),
      () => undefined
    )
    // refresh only reads stable values.
  }, [thread.data, threadId])

  useEffect(() => {
    if (notice === null) {
      return
    }

    const timer = setTimeout(() => {
      setNotice(null)
    }, noticeDurationInMilliseconds)

    return () => {
      clearTimeout(timer)
    }
  }, [notice])

  const flags = useMutation({
    mutationFn: (change: { isArchived?: boolean; isRead?: boolean }) =>
      setThreadFlags(threadId, change),
    onSuccess: async (_result, change) => {
      await refresh()

      if (change.isArchived === true || change.isRead === false) {
        void navigate(mailboxPath(address))
      }
    }
  })

  function handleSent(result: OutgoingMessage) {
    setEditing(null)

    if (result.state === 'failed') {
      if (result.message !== null) {
        setFailureNotices((current) => ({
          ...current,
          [result.id]: result.message ?? ''
        }))
      }
    } else {
      setNotice('Sent.')
    }

    void refresh()
  }

  function handleConflict(message: string) {
    setEditing(null)
    setNotice(message)
    void refresh()
  }

  function handleRetried(result: OutgoingMessage) {
    if (result.state === 'failed' && result.message !== null) {
      setFailureNotices((current) => ({
        ...current,
        [result.id]: result.message ?? ''
      }))
    }

    void refresh()
  }

  return (
    <div className="flex min-h-full flex-col bg-background">
      <div className="border-b border-border bg-surface md:hidden">
        <BackLink address={address} />
      </div>

      {thread.isPending ? <LoadingThread /> : null}

      {thread.isError ? (
        <div className="flex flex-col items-start gap-3 p-4" role="alert">
          <p className="text-sm">{thread.error.message}</p>

          <Button
            onClick={() => {
              void thread.refetch()
            }}
            variant="outline"
          >
            Try again
          </Button>
        </div>
      ) : null}

      {thread.isSuccess
        ? renderThread(thread.data)
        : null}
    </div>
  )

  function renderThread(data: Thread) {
    const now = new Date()
    const drafts = data.messages.filter((message) => message.state === 'draft')
    const visible = data.messages.filter(
      (message) => !(editing?.kind === 'draft' && message.id === editing.id)
    )
    const target = replyTarget(data.messages)
    const activeMailboxes = (me.data?.mailboxes ?? [])
      .filter((mailbox) => mailbox.state === 'active')
      .map((mailbox) => mailbox.address)
    const canSend = activeMailboxes.includes(data.mailbox)
    const editedDraft =
      editing?.kind === 'draft'
        ? data.messages.find((message) => message.id === editing.id)
        : undefined

    function startReply() {
      const draft = drafts.at(-1)

      setNotice(null)
      setEditing(
        draft === undefined
          ? { kind: 'reply' }
          : { id: draft.id, kind: 'draft' }
      )
    }

    return (
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4">
        <div className="flex flex-col gap-3">
          <h1 className="text-xl font-semibold break-words">
            {data.subject === '' ? '(no subject)' : data.subject}
          </h1>

          <div className="flex flex-wrap gap-2">
            <Button
              disabled={flags.isPending}
              onClick={() => {
                flags.mutate({ isArchived: !data.isArchived })
              }}
              variant="outline"
            >
              {data.isArchived ? 'Move to inbox' : 'Archive'}
            </Button>

            <Button
              disabled={flags.isPending}
              onClick={() => {
                flags.mutate({ isRead: false })
              }}
              variant="outline"
            >
              Mark unread
            </Button>
          </div>

          {flags.isError ? (
            <p className="text-sm text-red-700 dark:text-red-300" role="alert">
              {flags.error.message}
            </p>
          ) : null}
        </div>

        {notice === null ? null : (
          <p
            className="rounded-md bg-accent-soft px-3 py-2 text-sm text-accent"
            role="status"
          >
            {notice}
          </p>
        )}

        <div className="flex flex-col gap-3">
          {visible.map((message) => (
            <MessageCard
              failureNotice={failureNotices[message.id]}
              isExpanded={expanded[message.id] ?? defaultExpanded(data, message)}
              key={message.id}
              message={message}
              now={now}
              onEditDraft={(draft) => {
                setNotice(null)
                setEditing({ id: draft.id, kind: 'draft' })
              }}
              onRetried={handleRetried}
              onToggle={() => {
                setExpanded((current) => ({
                  ...current,
                  [message.id]:
                    !(current[message.id] ?? defaultExpanded(data, message))
                }))
              }}
            />
          ))}
        </div>

        {editing === null && canSend ? (
          <div>
            <Button onClick={startReply}>Reply</Button>
          </div>
        ) : null}

        {editing !== null && canSend ? (
          <section
            aria-label="Reply"
            className="rounded-lg border border-border bg-surface p-4"
          >
            {editedDraft === undefined ? (
              <ComposeForm
                from={data.mailbox}
                initialValues={{
                  cc: [],
                  subject: replySubject(data.subject),
                  text: '',
                  to: target?.to ?? []
                }}
                isFromFixed
                key="reply"
                mailboxes={[data.mailbox]}
                onClose={() => {
                  setEditing(null)
                  void refresh()
                }}
                onConflict={handleConflict}
                onSent={handleSent}
                replyToMessageId={target?.messageId}
              />
            ) : (
              <ComposeForm
                attachments={editedDraft.attachments}
                draftId={editedDraft.id}
                from={data.mailbox}
                initialValues={{
                  cc: editedDraft.cc,
                  subject: editedDraft.subject,
                  text: editedDraft.text,
                  to: editedDraft.to
                }}
                isFromFixed
                key={editedDraft.id}
                mailboxes={[data.mailbox]}
                onClose={() => {
                  setEditing(null)
                  void refresh()
                }}
                onConflict={handleConflict}
                onSent={handleSent}
              />
            )}
          </section>
        ) : null}
      </div>
    )
  }
}

function LoadingThread() {
  return (
    <div
      aria-busy="true"
      aria-label="Loading conversation"
      className="flex flex-col gap-3 p-4"
      role="status"
    >
      <Skeleton className="h-7 w-2/3" />
      <Skeleton className="h-24 w-full" />
      <Skeleton className="h-24 w-full" />
    </div>
  )
}

function readLocationState(state: unknown): ThreadLocationState {
  if (typeof state !== 'object' || state === null) {
    return {}
  }

  const result: ThreadLocationState = {}

  if ('notice' in state && typeof state.notice === 'string') {
    result.notice = state.notice
  }

  if (
    'failureNotice' in state &&
    typeof state.failureNotice === 'object' &&
    state.failureNotice !== null &&
    'id' in state.failureNotice &&
    'message' in state.failureNotice &&
    typeof state.failureNotice.id === 'string' &&
    typeof state.failureNotice.message === 'string'
  ) {
    result.failureNotice = {
      id: state.failureNotice.id,
      message: state.failureNotice.message
    }
  }

  return result
}
