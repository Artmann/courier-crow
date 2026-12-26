import { replySubject } from '@couriercrow/core/mail-rules'
import { Button, cn, Skeleton } from '@couriercrow/ui'
import { useQueryClient } from '@tanstack/react-query'
import { Archive, ArchiveRestore, ChevronLeft, Mail, MailOpen, Reply } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import invariant from 'tiny-invariant'

import { useMe, useThread } from '../api/queries'
import type {
  Attachment,
  Message,
  OutgoingMessage,
  Thread
} from '../api/types'
import { IconButton, IconLink } from '../icon-button'
import { useChangeThreadFlags, useThreadSummary } from '../mailboxes/thread-collection'
import { useInbox, useThreadActions } from '../mailboxes/use-inbox'
import { ArchivedUnsavedText } from './archived-unsaved-text'
import { ComposeForm } from './compose-form'
import { replyTarget } from './compose-helpers'
import { MessageCard } from './message-card'
import { ThreadPanel } from './thread-panel'
import { useNewestInView } from './use-newest-in-view'
import {
  forgetUnsaved,
  useUnsaved,
  type UnsavedDraft
} from './unsaved-drafts'

// What the page that opened the thread passes along in the location state.
export type ThreadLocationState = {
  failureNotice?: { id: string; message: string }
  notice?: string
}

// What a compose form opens with. It is taken once, when the session starts,
// so a refetch of the thread cannot change the form under the reader.
type SessionStart = {
  attachments: Attachment[]
  // The text comes from a save that failed, so it is saved again at once.
  isRecovered: boolean
  cc: string[]
  draftId: string | null
  replyToMessageId: string | undefined
  subject: string
  text: string
  to: string[]
}

// One use of the compose form: from opening it to sending or closing it.
type Session = {
  // The draft of the form, once there is one. The thread does not show that
  // draft as a separate row.
  draftId: string | null
  key: number
  start: SessionStart
}

const noticeDurationInMilliseconds = 6000

export const sentNotice =
  'Sent. Cloudflare accepted it for delivery. If it bounces, this conversation becomes unread and says so.'

export function ThreadView() {
  const { address, threadId } = useParams()

  invariant(address, 'The route always has an address.')
  invariant(threadId, 'The route always has a thread id.')

  return <ThreadContent address={address} key={threadId} threadId={threadId} />
}

// Back to the list, on a phone. From md up the list is beside it.
export function BackLink() {
  const { listLink } = useInbox()

  return (
    <IconLink className="md:hidden" icon={ChevronLeft} label="Back to list" to={listLink} />
  )
}

// Opens the reply, or goes back to the one that is open.
export function focusReply() {
  const opener = document.querySelector<HTMLButtonElement>('[data-reply]')

  if (opener !== null) {
    opener.click()

    return
  }

  document.querySelector<HTMLTextAreaElement>('[data-reply-form] textarea')?.focus()
}

// The messages that show one line each when a thread opens: all that were sent
// or received before the newest. One that failed, did not reach everyone or is
// still on its way needs a look, so it stays open.
function foldedAtStart(thread: Thread): Set<string> {
  const newest = thread.messages.findLast(({ state }) => state !== 'draft')

  return new Set(
    thread.messages
      .filter(
        ({ deliveryProblems = [], id, state }) =>
          id !== newest?.id &&
          deliveryProblems.length === 0 &&
          (state === 'received' || state === 'sent')
      )
      .map(({ id }) => id)
  )
}

function draftStart(message: Message): SessionStart {
  return {
    attachments: message.attachments,
    isRecovered: false,
    cc: message.cc,
    draftId: message.id,
    replyToMessageId: undefined,
    subject: message.subject,
    text: message.text,
    to: message.to
  }
}

function recoveredStart(recovered: UnsavedDraft): SessionStart {
  return {
    attachments: [],
    isRecovered: true,
    cc: recovered.cc,
    // A draft that was sent or is gone cannot be saved to again.
    draftId: recovered.isConflict ? null : recovered.draftId,
    replyToMessageId: recovered.replyToMessageId,
    subject: recovered.subject,
    text: recovered.text,
    to: recovered.to
  }
}

function ThreadContent({
  address,
  threadId
}: {
  address: string
  threadId: string
}) {
  const changeFlags = useChangeThreadFlags()
  const { list, listLink } = useInbox()
  const location = useLocation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const me = useMe()
  const summary = useThreadSummary(threadId)
  const thread = useThread(threadId)
  const { toggleArchived, toggleRead } = useThreadActions()

  const fromLocation = readLocationState(location.state)

  const [session, setSession] = useState<Session | null>(null)
  // Text of this thread that could not be saved, as soon as there is some.
  const recovered = useUnsaved(threadId)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [failureNotices, setFailureNotices] = useState<Record<string, string>>(
    fromLocation.failureNotice === undefined
      ? {}
      : { [fromLocation.failureNotice.id]: fromLocation.failureNotice.message }
  )
  const [notice, setNotice] = useState<string | null>(
    fromLocation.notice ?? null
  )

  // Whether this view marks the thread read. Decided once, from the first data:
  // a thread that is read when it opens is never marked again, so Mark unread
  // is not undone by the refetch that follows it.
  const readDecision = useRef<'leave' | 'mark' | 'unknown'>('unknown')
  // Its last message was discarded. What is cached of it goes with the page;
  // sooner, the page would ask for it again.
  const isGone = useRef(false)
  const isMarkingRead = useRef(false)
  const markReadAttempts = useRef(0)
  const nextSessionKey = useRef(0)
  // Decided once, so a message that comes in or goes out later does not fold
  // the one that is being read.
  const folded = useRef<Set<string>>(undefined)
  const scroller = useRef<HTMLDivElement>(null)

  if (thread.data !== undefined) {
    folded.current ??= foldedAtStart(thread.data)
  }

  useNewestInView(scroller, thread.isSuccess, thread.isFetchedAfterMount)

  const activeMailboxes = (me.data?.mailboxes ?? [])
    .filter((mailbox) => mailbox.state === 'active')
    .map((mailbox) => mailbox.address)
  const canSend = thread.data !== undefined && activeMailboxes.includes(thread.data.mailbox)
  // Stored text is dealt with first, so starting something new cannot bury it.
  const isLocked = recovered !== undefined

  function refresh() {
    return Promise.all([
      queryClient.invalidateQueries({ queryKey: ['thread', threadId] }),
      queryClient.invalidateQueries({ queryKey: ['threads'] }),
      queryClient.invalidateQueries({ queryKey: ['me'] })
    ])
  }

  useEffect(
    () => () => {
      if (isGone.current) {
        queryClient.removeQueries({ queryKey: ['thread', threadId] })
      }
    },
    [queryClient, threadId]
  )

  // A failed attempt is logged and tried once more on the next refetch.
  useEffect(() => {
    if (thread.data === undefined) {
      return
    }

    // A copy from an earlier visit can say read while there is new mail, so
    // only what was read from the API since decides to leave it.
    if (readDecision.current === 'unknown') {
      if (!thread.data.isRead || summary?.isRead === false) {
        readDecision.current = 'mark'
      } else if (thread.isFetchedAfterMount) {
        readDecision.current = 'leave'
      }
    }

    if (readDecision.current !== 'mark' || isMarkingRead.current) {
      return
    }

    isMarkingRead.current = true
    markReadAttempts.current += 1

    changeFlags(threadId, { isRead: true })
      .then(
        () => {
          readDecision.current = 'leave'
        },
        (error: unknown) => {
          console.error('The thread could not be marked read.', error)

          if (markReadAttempts.current >= 2) {
            readDecision.current = 'leave'
          }
        }
      )
      .finally(() => {
        isMarkingRead.current = false
      })
    // Only a new answer of the API is a reason to look again.
  }, [thread.dataUpdatedAt, thread.isFetchedAfterMount, threadId])

  // New mail shows in the list first. The open thread is read again then.
  const newestInList = summary === undefined ? undefined : `${summary.lastMessageAt} ${summary.messageCount}`
  const seenInList = useRef(newestInList)

  useEffect(() => {
    if (seenInList.current !== undefined && seenInList.current !== newestInList) {
      void queryClient.invalidateQueries({ queryKey: ['thread', threadId] })
    }

    seenInList.current = newestInList
  }, [newestInList, queryClient, threadId])

  // A message that bounced makes the thread unread and nothing else in the
  // list. When the list says unread and this view does not, there is news.
  const isUnreadInList = summary?.isRead === false

  useEffect(() => {
    if (isUnreadInList && thread.data?.isRead === true) {
      void queryClient.invalidateQueries({ queryKey: ['thread', threadId] })
    }
    // Only a change in the list is a reason to look again.
  }, [isUnreadInList, queryClient, threadId])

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

  function startSession(start: SessionStart) {
    setNotice(null)
    nextSessionKey.current += 1
    setSession({ draftId: start.draftId, key: nextSessionKey.current, start })
  }

  function handleSent(result: OutgoingMessage) {
    setSession(null)

    if (result.state === 'failed') {
      if (result.notice !== null) {
        setFailureNotices((current) => ({
          ...current,
          [result.id]: result.notice ?? ''
        }))
      }
    } else {
      setNotice(sentNotice)
    }

    // The message shows at once, not only after the thread is read again.
    queryClient.setQueryData<Thread>(['thread', threadId], (current) =>
      current === undefined
        ? undefined
        : {
            ...current,
            messages: [
              ...current.messages.filter((message) => message.id !== result.id),
              {
                ...result,
                authentication: null,
                automatic: null,
                html: null,
                isParsed: true,
                isTruncated: false,
                replyTo: []
              }
            ]
          }
    )
    void refresh()
  }

  function handleConflict(message: string) {
    setSession(null)
    setNotice(message)
    void refresh()
  }

  function handleRetried(result: OutgoingMessage) {
    if (result.state === 'failed' && result.notice !== null) {
      setFailureNotices((current) => ({
        ...current,
        [result.id]: result.notice ?? ''
      }))
    }

    void refresh()
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-12 shrink-0 items-center gap-0.5 pr-2 pl-1 md:h-11 md:pl-6">
        <BackLink />

        <p className="mr-auto truncate text-muted-foreground">
          {thread.data === undefined ? address : thread.data.mailbox}
        </p>

        {/* On a phone the reply box itself stays at the bottom of the screen. */}
        {canSend ? (
          <Button
            aria-keyshortcuts="r"
            className="mr-1.5 hidden md:inline-flex"
            disabled={isLocked && session === null}
            onClick={focusReply}
            title="Reply (R)"
            variant="outline"
          >
            <Reply aria-hidden="true" className="size-4" strokeWidth={1.5} />
            Reply
          </Button>
        ) : null}

        {thread.data === undefined ? null : (
          <>
            <IconButton
              icon={thread.data.isRead ? Mail : MailOpen}
              label={thread.data.isRead ? 'Mark unread' : 'Mark read'}
              onClick={() => {
                toggleRead(threadId)
              }}
              shortcut="u"
            />

            <IconButton
              icon={thread.data.isArchived ? ArchiveRestore : Archive}
              label={thread.data.isArchived ? 'Move to inbox' : 'Archive'}
              onClick={() => {
                toggleArchived(threadId)
              }}
              shortcut="e"
            />
          </>
        )}
      </div>

      <div
        className="flex min-h-0 flex-1 items-start gap-10 overflow-y-auto px-4 pt-4 pb-10 [scrollbar-width:thin] md:px-6 md:pt-5 md:pb-14"
        ref={scroller}
      >
        <div className="max-w-240 min-w-0 flex-1">
          {thread.isPending ? <LoadingThread /> : null}

          {thread.isError ? (
            // The list beside it says the same when everything fails.
            <div
              className={cn(
                'flex flex-col items-start gap-3',
                list.error?.message === thread.error.message && 'md:hidden'
              )}
              role="alert"
            >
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

          {thread.isSuccess ? renderThread(thread.data) : null}
        </div>

        {thread.isSuccess ? <ThreadPanel thread={thread.data} /> : null}
      </div>
    </div>
  )

  function renderThread(data: Thread) {
    // Reading dataUpdatedAt renders the thread again after every refetch,
    // even when nothing in it changed, so a send that is now stuck shows so.
    const now = new Date(Math.max(Date.now(), thread.dataUpdatedAt))
    // The draft that the open form edits is shown by the form, not as a row.
    // A message that has taken its id is shown: only a draft is hidden.
    const visible = data.messages.filter(
      (message) =>
        !(message.id === session?.draftId && message.state === 'draft')
    )
    const target = replyTarget(data.messages)

    // A thread whose only message was the discarded draft is gone, so the
    // reader goes back to the mailbox instead of to a thread that is not
    // there any more.
    function handleDraftDiscarded(draftId: string) {
      const isThreadGone = data.messages.every(
        (message) => message.id === draftId
      )

      if (!isThreadGone) {
        void refresh()

        return
      }

      isGone.current = true
      void queryClient.invalidateQueries({ queryKey: ['threads'] })
      void queryClient.invalidateQueries({ queryKey: ['me'] })
      void navigate(listLink)
    }

    // A reply is always a new draft. Drafts of the thread, a colleague's
    // included, are opened only with their own Edit draft button.
    function startReply() {
      startSession({
        attachments: [],
        cc: [],
        draftId: null,
        isRecovered: false,
        replyToMessageId: target?.messageId,
        subject: replySubject(data.subject),
        text: '',
        to: target?.to ?? []
      })
    }

    return (
      <div className="flex flex-col">
        <h1 className="mb-7 text-xl leading-[1.3] font-semibold tracking-[-0.018em] text-balance break-words">
          {data.subject === '' ? '(no subject)' : data.subject}
        </h1>

        {recovered !== undefined && session === null && !canSend ? (
          <ArchivedUnsavedText
            draft={recovered}
            onDiscard={() => {
              forgetUnsaved(threadId)
            }}
          />
        ) : null}

        {recovered !== undefined && session === null && canSend ? (
          <div
            className="mb-7 flex max-w-170 flex-col items-start gap-2 rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100"
            role="alert"
          >
            <p>Your last changes could not be saved. {recovered.message}</p>

            <div className="flex flex-wrap gap-2">
              <Button
                onClick={() => {
                  startSession(recoveredStart(recovered))
                }}
                variant="outline"
              >
                Reopen draft
              </Button>

              <Button
                onClick={() => {
                  forgetUnsaved(threadId)
                }}
                variant="outline"
              >
                Discard
              </Button>
            </div>
          </div>
        ) : null}

        <div className="flex flex-col">
          {visible.map((message) => (
            <MessageCard
              canEditDraft={canSend}
              failureNotice={failureNotices[message.id]}
              isDraftLocked={isLocked}
              isExpanded={expanded[message.id] ?? folded.current?.has(message.id) !== true}
              key={message.id}
              message={message}
              now={now}
              onDraftDiscarded={() => {
                handleDraftDiscarded(message.id)
              }}
              onEditDraft={(draft) => {
                startSession(draftStart(draft))
              }}
              onRetried={handleRetried}
              onToggle={() => {
                setExpanded((current) => ({
                  ...current,
                  [message.id]:
                    !(current[message.id] ?? folded.current?.has(message.id) !== true)
                }))
              }}
            />
          ))}
        </div>

        {notice === null ? null : (
          <p className="mb-4 text-muted-foreground md:ml-9 md:max-w-161" role="status">
            {notice}
          </p>
        )}

        {session === null && canSend ? (
          // On a phone it stays in reach at the bottom of the screen, over the
          // 40px of padding under the thread.
          <div className="sticky -bottom-10 z-10 -mx-4 flex flex-col gap-2 bg-surface px-4 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:static md:z-auto md:mx-0 md:ml-9 md:max-w-161 md:p-0">
            <button
              className="flex min-h-12 w-full cursor-text flex-col justify-center rounded-[10px] bg-raised px-3.5 md:min-h-26 md:justify-between md:py-3 text-left text-muted-foreground shadow-panel outline-none hover:shadow-panel-focus focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-default disabled:opacity-60"
              data-reply=""
              disabled={isLocked}
              onClick={startReply}
              type="button"
            >
              <span className="text-sm">Reply to {replyName(data, target)}…</span>
              <span className="hidden text-xs md:inline">From {data.mailbox}</span>
            </button>

            {isLocked ? (
              <p className="text-muted-foreground">
                Reopen or discard your unsaved draft first.
              </p>
            ) : null}
          </div>
        ) : null}

        {/* An open form stays when the mailbox is archived meanwhile: it says
            so and does not send, and the text stays on screen. */}
        {session !== null ? (
          <section
            aria-label="Reply"
            className="md:ml-9 md:max-w-161"
            data-reply-form=""
          >
            <ComposeForm
              attachments={session.start.attachments}
              draftId={session.start.draftId}
              from={data.mailbox}
              isRecovered={session.start.isRecovered}
              initialValues={{
                cc: session.start.cc,
                subject: session.start.subject,
                text: session.start.text,
                to: session.start.to
              }}
              isFromFixed
              key={session.key}
              mailboxes={canSend ? [data.mailbox] : []}
              onClose={() => {
                setSession(null)
                void refresh()
              }}
              onConflict={handleConflict}
              onDiscarded={() => {
                const draftId = session.draftId

                setSession(null)

                if (draftId === null) {
                  void refresh()
                } else {
                  handleDraftDiscarded(draftId)
                }
              }}
              onDraftCreated={(id) => {
                setSession((current) =>
                  current === null ? current : { ...current, draftId: id }
                )
              }}
              onSent={handleSent}
              recoveryKey={threadId}
              replyToMessageId={session.start.replyToMessageId}
            />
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
      className="max-w-170"
      role="status"
    >
      <Skeleton className="mb-7 h-6.5 w-1/2" />

      <div className="flex gap-3">
        <Skeleton className="size-6 shrink-0 rounded-full" />

        <div className="flex flex-1 flex-col gap-3 pt-1">
          <Skeleton className="mb-1 h-4 w-1/3" />
          <Skeleton className="h-3.5 w-full" />
          <Skeleton className="h-3.5 w-11/12" />
          <Skeleton className="h-3.5 w-3/5" />
        </div>
      </div>
    </div>
  )
}

// Who the reply goes to: the sender by name, or the address replies go to when
// that is another one.
function replyName(thread: Thread, target: ReturnType<typeof replyTarget>): string {
  const address = target?.to[0]
  const sender = thread.messages.findLast((message) => message.from.address === address)?.from

  return sender?.name ?? address ?? 'this conversation'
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
