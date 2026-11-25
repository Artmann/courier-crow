import { replySubject } from '@couriercrow/core/mail-rules'
import { Button, Skeleton } from '@couriercrow/ui'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronLeft } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router'
import invariant from 'tiny-invariant'

import { setThreadFlags } from '../api/actions'
import { useMe, useThread } from '../api/queries'
import type {
  Attachment,
  Message,
  OutgoingMessage,
  Thread
} from '../api/types'
import { mailboxPath } from '../paths'
import { ArchivedUnsavedText } from './archived-unsaved-text'
import { ComposeForm } from './compose-form'
import { replyTarget } from './compose-helpers'
import { MessageCard } from './message-card'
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

// Bounces are not shown in slice 1, so "sent" means Cloudflare accepted it.
export const sentNotice =
  'Sent. Cloudflare accepted it for delivery. If it bounces, the bounce is not shown here.'

export function ThreadView() {
  const { address, threadId } = useParams()

  invariant(address, 'The route always has an address.')
  invariant(threadId, 'The route always has a thread id.')

  return <ThreadContent address={address} key={threadId} threadId={threadId} />
}

export function BackLink({ address }: { address: string }) {
  return (
    <Link
      className="inline-flex min-h-12 items-center gap-1 px-3 text-sm font-medium text-accent-text outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset md:hidden"
      to={mailboxPath(address)}
    >
      <ChevronLeft aria-hidden="true" className="size-4" />
      Back to {address}
    </Link>
  )
}

// Only the newest message is open when a thread opens.
function defaultExpanded(thread: Thread, message: Message): boolean {
  return thread.messages.at(-1)?.id === message.id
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
  const location = useLocation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const me = useMe()
  const thread = useThread(threadId)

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
  const isMarkingRead = useRef(false)
  const markReadAttempts = useRef(0)
  const nextSessionKey = useRef(0)

  function refresh() {
    return Promise.all([
      queryClient.invalidateQueries({ queryKey: ['thread', threadId] }),
      queryClient.invalidateQueries({ queryKey: ['threads'] }),
      queryClient.invalidateQueries({ queryKey: ['me'] })
    ])
  }

  // A failed attempt is logged and tried once more on the next refetch.
  useEffect(() => {
    if (thread.data === undefined) {
      return
    }

    if (readDecision.current === 'unknown') {
      readDecision.current = thread.data.isRead ? 'leave' : 'mark'
    }

    if (readDecision.current !== 'mark' || isMarkingRead.current) {
      return
    }

    isMarkingRead.current = true
    markReadAttempts.current += 1

    setThreadFlags(threadId, { isRead: true })
      .then(
        () => {
          readDecision.current = 'leave'

          return refresh()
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
    // refresh only reads stable values.
  }, [thread.data, thread.dataUpdatedAt, threadId])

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
    const activeMailboxes = (me.data?.mailboxes ?? [])
      .filter((mailbox) => mailbox.state === 'active')
      .map((mailbox) => mailbox.address)
    const canSend = activeMailboxes.includes(data.mailbox)
    // Stored text is dealt with first, so starting something new cannot bury it.
    const isLocked = recovered !== undefined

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

      queryClient.removeQueries({ queryKey: ['thread', threadId] })
      void queryClient.invalidateQueries({ queryKey: ['threads'] })
      void queryClient.invalidateQueries({ queryKey: ['me'] })
      void navigate(mailboxPath(address))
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
            className="flex flex-col items-start gap-2 rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100"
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

        {notice === null ? null : (
          <p
            className="rounded-md bg-accent-soft px-3 py-2 text-sm text-accent-text"
            role="status"
          >
            {notice}
          </p>
        )}

        <div className="flex flex-col gap-3">
          {visible.map((message) => (
            <MessageCard
              canEditDraft={canSend}
              failureNotice={failureNotices[message.id]}
              isDraftLocked={isLocked}
              isExpanded={expanded[message.id] ?? defaultExpanded(data, message)}
              key={message.id}
              mailbox={data.mailbox}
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
                    !(current[message.id] ?? defaultExpanded(data, message))
                }))
              }}
            />
          ))}
        </div>

        {session === null && canSend ? (
          <div className="flex flex-col items-start gap-2">
            <Button disabled={isLocked} onClick={startReply}>
              Reply
            </Button>

            {isLocked ? (
              <p className="text-sm text-muted-foreground">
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
            className="rounded-lg border border-border bg-surface p-4"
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
