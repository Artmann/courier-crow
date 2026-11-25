import { stuckAfterMilliseconds } from '@couriercrow/core/mail-rules'
import { Button, cn, Dialog } from '@couriercrow/ui'
import { useQuery } from '@tanstack/react-query'
import { ChevronDown, ChevronRight, UserRound } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router'

import { discardDraft, giveUpMessage, retryMessage } from '../api/actions'
import { ApiError } from '../api/client'
import { contactQuery } from '../api/queries'
import type { Authentication, Message, OutgoingMessage } from '../api/types'
import { statusLabel, statusTone } from '../contacts/contact-status'
import { formatThreadTime } from '../mailboxes/format-thread'
import { contactPath } from '../paths'
import { AttachmentList } from './attachment-list'
import { DiscardDraftDialog } from './discard-draft-dialog'
import { HtmlFrame } from './html-frame'

type MessageCardProps = {
  // False in an archived mailbox, where a draft can be read but not sent.
  canEditDraft: boolean
  // The text the API gave when this message failed to send, if it is known.
  failureNotice?: string | undefined
  // Unsaved text of the thread comes first: the draft cannot be opened yet.
  isDraftLocked: boolean
  isExpanded: boolean
  // The mailbox of the thread, whose contact the sender may be.
  mailbox: string
  message: Message
  now: Date
  onDraftDiscarded: () => void
  onEditDraft: (message: Message) => void
  onRetried: (result: OutgoingMessage) => void
  onToggle: () => void
}

type CheckResult = 'Failed' | 'Not checked' | 'Passed'

const failedResults = new Set(['fail', 'permerror', 'softfail', 'temperror'])

export function MessageCard({
  canEditDraft,
  failureNotice,
  isDraftLocked,
  isExpanded,
  mailbox,
  message,
  now,
  onDraftDiscarded,
  onEditDraft,
  onRetried,
  onToggle
}: MessageCardProps) {
  // The sender of received mail is a contact of the mailbox unless it is one
  // of our own mailboxes; the API answers 404 then, and nothing is shown.
  const senderContact = useQuery({
    ...contactQuery(mailbox, message.from.address),
    enabled: message.state === 'received',
    retry: false,
    staleTime: 60_000
  })
  const contact = senderContact.data?.contact

  if (message.state === 'draft') {
    return (
      <DraftRow
        canEdit={canEditDraft}
        isLocked={isDraftLocked}
        message={message}
        onDiscarded={onDraftDiscarded}
        onEdit={onEditDraft}
      />
    )
  }

  const time = message.sentAt ?? message.createdAt
  const sender = senderLabel(message)

  return (
    <article
      aria-label={`Message from ${sender.name}`}
      className="rounded-lg border border-border bg-surface outline-none"
      tabIndex={-1}
    >
      <button
        aria-expanded={isExpanded}
        className="flex min-h-14 w-full items-center gap-3 rounded-lg px-4 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
        onClick={onToggle}
        type="button"
      >
        {isExpanded ? (
          <ChevronDown
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground"
          />
        ) : (
          <ChevronRight
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground"
          />
        )}

        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-semibold">{sender.name}</span>

            {contact === undefined || contact.status === 'none' ? null : (
              <span
                className={cn(
                  'shrink-0 rounded-sm px-1.5 py-0.5 text-xs font-normal',
                  statusTone(contact.status)
                )}
              >
                {statusLabel(contact.status)}
              </span>
            )}
          </span>

          {isExpanded ? (
            <span className="truncate text-xs text-muted-foreground">
              {sender.address}
            </span>
          ) : (
            <span className="truncate text-sm text-muted-foreground">
              {snippet(message)}
            </span>
          )}
        </span>

        {message.state === 'sent' ? (
          <span
            className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
            title="Accepted by Cloudflare for delivery"
          >
            Sent
          </span>
        ) : null}

        {message.automatic === 'reply' ? (
          <span
            className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
            title="Sent by a program, such as an out-of-office reply. It does not count as a reply."
          >
            Automatic reply
          </span>
        ) : null}

        {message.automatic === 'list' ? (
          <span
            className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
            title="Sent through a mailing list or as bulk mail."
          >
            List mail
          </span>
        ) : null}

        <MessageTime now={now} value={time} />
      </button>

      {isExpanded ? (
        <div className="flex flex-col gap-4 border-t border-border px-4 py-4">
          {contact === undefined ? null : (
            <Link
              aria-label={`Contact page of ${sender.name}`}
              className="inline-flex min-h-11 w-fit items-center gap-1 text-sm font-medium text-accent-text underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent md:min-h-0"
              to={contactPath(mailbox, contact.address)}
            >
              <UserRound aria-hidden="true" className="size-4" />
              Contact page
            </Link>
          )}

          <Details message={message} />

          <MessageBody
            failureNotice={failureNotice}
            message={message}
            now={now}
            onRetried={onRetried}
          />

          <AttachmentList attachments={message.attachments} />
        </div>
      ) : null}
    </article>
  )
}

function authenticationResult(value: string | null | undefined): CheckResult {
  if (value === null || value === undefined) {
    return 'Not checked'
  }

  const result = value.toLowerCase()

  if (result === 'pass') {
    return 'Passed'
  }

  return failedResults.has(result) ? 'Failed' : 'Not checked'
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-2">
      <dt className="w-16 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{value}</dd>
    </div>
  )
}

function Details({ message }: { message: Message }) {
  const [isOpen, setIsOpen] = useState(false)
  const authentication: Authentication | null = message.authentication

  return (
    <div className="flex flex-col gap-2">
      <button
        aria-expanded={isOpen}
        className="inline-flex min-h-11 w-fit items-center gap-1 rounded-md pr-2 text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-accent md:min-h-8"
        onClick={() => {
          setIsOpen((open) => !open)
        }}
        type="button"
      >
        {isOpen ? (
          <ChevronDown aria-hidden="true" className="size-4" />
        ) : (
          <ChevronRight aria-hidden="true" className="size-4" />
        )}
        Details
      </button>

      {isOpen ? (
        <dl className="flex flex-col gap-1 rounded-md bg-muted px-3 py-2 text-sm">
          <DetailRow label="From" value={senderText(message)} />

          {hasOwnReplyTo(message) ? (
            <DetailRow label="Reply-To" value={message.replyTo.join(', ')} />
          ) : null}

          <DetailRow label="To" value={message.to.join(', ')} />

          {message.cc.length > 0 ? (
            <DetailRow label="Cc" value={message.cc.join(', ')} />
          ) : null}

          <DetailRow
            label="Date"
            value={fullTime(message.sentAt ?? message.createdAt)}
          />
          <DetailRow label="SPF" value={authenticationResult(authentication?.spf)} />
          <DetailRow
            label="DKIM"
            value={authenticationResult(authentication?.dkim)}
          />
          <DetailRow
            label="DMARC"
            value={authenticationResult(authentication?.dmarc)}
          />
        </dl>
      ) : null}
    </div>
  )
}

function DraftRow({
  canEdit,
  isLocked,
  message,
  onDiscarded,
  onEdit
}: {
  canEdit: boolean
  isLocked: boolean
  message: Message
  onDiscarded: () => void
  onEdit: (message: Message) => void
}) {
  const [error, setError] = useState<string | null>(null)
  const [isConfirming, setIsConfirming] = useState(false)
  const [isDiscarding, setIsDiscarding] = useState(false)

  async function discard() {
    setIsConfirming(false)
    setError(null)
    setIsDiscarding(true)

    try {
      await discardDraft(message.id)
      onDiscarded()
    } catch (caught) {
      // A draft that is gone already counts as discarded.
      if (caught instanceof ApiError && caught.status === 404) {
        onDiscarded()

        return
      }

      setError(
        caught instanceof Error
          ? caught.message
          : 'The draft could not be discarded. Try again.'
      )
    } finally {
      setIsDiscarding(false)
    }
  }

  // A draft with text or attachments is discarded only after a question.
  function requestDiscard() {
    if (message.text.trim() !== '' || message.attachments.length > 0) {
      setIsConfirming(true)

      return
    }

    void discard()
  }

  if (!canEdit) {
    return (
      <article
        aria-label="Draft"
        className="flex flex-col gap-2 rounded-lg border border-dashed border-border bg-surface px-4 py-3"
      >
        <span className="text-sm font-semibold">Draft</span>

        {message.to.length > 0 ? (
          <span className="text-sm text-muted-foreground">
            To {message.to.join(', ')}
          </span>
        ) : null}

        <p className="text-sm break-words whitespace-pre-wrap">
          {message.text === '' ? 'This draft has no text.' : message.text}
        </p>

        <p className="text-sm text-muted-foreground">
          This mailbox is archived. Drafts can be read but not sent.
        </p>
      </article>
    )
  }

  return (
    <article
      aria-label="Draft"
      className="flex flex-col gap-2 rounded-lg border border-dashed border-border bg-surface px-4 py-2"
    >
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-sm font-semibold">Draft</span>

          <span className="truncate text-sm text-muted-foreground">
            {message.to.length > 0 ? `To ${message.to.join(', ')}. ` : ''}
            {snippet(message)}
          </span>

          {isLocked ? (
            <span className="text-sm text-muted-foreground">
              Reopen or discard your unsaved draft first.
            </span>
          ) : null}
        </span>

        <div className="flex gap-2">
          <Button
            disabled={isLocked || isDiscarding}
            onClick={() => {
              onEdit(message)
            }}
            variant="outline"
          >
            Edit draft
          </Button>

          <Button
            disabled={isDiscarding}
            onClick={requestDiscard}
            variant="outline"
          >
            Discard
          </Button>
        </div>
      </div>

      {error === null ? null : (
        <p className="text-sm text-red-700 dark:text-red-300" role="alert">
          {error}
        </p>
      )}

      <DiscardDraftDialog
        onCancel={() => {
          setIsConfirming(false)
        }}
        onDiscard={() => void discard()}
        open={isConfirming}
      />
    </article>
  )
}

function failureText(message: Message, notice: string | undefined): string {
  if (notice !== undefined) {
    return notice
  }

  if (message.notice !== undefined && message.notice !== null) {
    return message.notice
  }

  const first = message.to[0] ?? 'the recipient'
  const others = message.to.length + message.cc.length - 1
  const recipients = others > 0 ? `${first} and ${others} more` : first

  if (message.isOutcomeUncertain) {
    return `We could not confirm that the message to ${recipients} was sent. Check with the recipient before sending it again.`
  }

  return `The message to ${recipients} was not sent: ${message.failureReason ?? 'the reason is unknown'}.`
}

function FailedActions({
  message,
  onRetried
}: {
  message: Message
  onRetried: (result: OutgoingMessage) => void
}) {
  const [error, setError] = useState<string | null>(null)
  const [isConfirming, setIsConfirming] = useState(false)
  const [isRetrying, setIsRetrying] = useState(false)

  async function retry(confirmPossibleDuplicate: boolean) {
    setError(null)
    setIsRetrying(true)

    try {
      onRetried(await retryMessage(message.id, { confirmPossibleDuplicate }))
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : 'The message could not be sent. Try again.'
      )
    } finally {
      setIsRetrying(false)
    }
  }

  return (
    <div className="flex flex-col items-start gap-2">
      {message.isOutcomeUncertain ? (
        <Button
          disabled={isRetrying}
          onClick={() => {
            setIsConfirming(true)
          }}
        >
          Send again
        </Button>
      ) : (
        <Button
          disabled={isRetrying}
          onClick={() => {
            void retry(false)
          }}
        >
          Retry
        </Button>
      )}

      {error === null ? null : (
        <p className="text-sm text-red-700 dark:text-red-300" role="alert">
          {error}
        </p>
      )}

      <Dialog
        description="This message may already have been sent. Sending again could deliver it twice."
        onClose={() => {
          setIsConfirming(false)
        }}
        open={isConfirming}
        title="Send again?"
      >
        <Button
          onClick={() => {
            setIsConfirming(false)
          }}
          variant="outline"
        >
          Cancel
        </Button>

        <Button
          onClick={() => {
            setIsConfirming(false)
            void retry(true)
          }}
        >
          Send again
        </Button>
      </Dialog>
    </div>
  )
}

// A send that has not finished after stuckAfterMilliseconds most likely never
// will. The API refuses to give up on a message any sooner.
function isSendingTooLong(message: Message, now: Date): boolean {
  if (message.queuedAt === undefined || message.queuedAt === null) {
    return false
  }

  const queuedAt = new Date(message.queuedAt).getTime()

  return (
    !Number.isNaN(queuedAt) && now.getTime() - queuedAt > stuckAfterMilliseconds
  )
}

// A message whose send never finished. Giving up makes it a failed message
// that may have been sent, so sending it again asks first.
function StuckActions({
  message,
  onGivenUp
}: {
  message: Message
  onGivenUp: (result: OutgoingMessage) => void
}) {
  const [error, setError] = useState<string | null>(null)
  const [isGivingUp, setIsGivingUp] = useState(false)

  async function giveUp() {
    setError(null)
    setIsGivingUp(true)

    try {
      onGivenUp(await giveUpMessage(message.id))
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : 'The message could not be changed. Try again.'
      )
    } finally {
      setIsGivingUp(false)
    }
  }

  return (
    <div
      className="flex flex-col items-start gap-3 rounded-md border border-border bg-muted p-3"
      role="status"
    >
      <p className="text-sm">
        This message has been sending for a while. It may or may not have been
        sent.
      </p>

      <Button
        disabled={isGivingUp}
        onClick={() => {
          void giveUp()
        }}
        variant="outline"
      >
        Stop waiting
      </Button>

      {error === null ? null : (
        <p className="text-sm text-red-700 dark:text-red-300" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}

// Reply-To is worth showing only when replies go somewhere else than From.
function hasOwnReplyTo(message: Message): boolean {
  return message.replyTo.some((address) => address !== message.from.address)
}

function fullTime(value: string): string {
  const date = new Date(value)

  if (Number.isNaN(date.getTime())) {
    return ''
  }

  return date.toLocaleString(undefined, {
    dateStyle: 'full',
    timeStyle: 'short'
  })
}

function MessageBody({
  failureNotice,
  message,
  now,
  onRetried
}: {
  failureNotice: string | undefined
  message: Message
  now: Date
  onRetried: (result: OutgoingMessage) => void
}) {
  const originalLink = (
    <a
      className="text-sm font-medium text-accent-text underline underline-offset-2"
      download
      href={`/api/messages/${encodeURIComponent(message.id)}/raw`}
    >
      Download original
    </a>
  )

  const textBody = (
    <p
      className={cn(
        'text-sm leading-relaxed break-words whitespace-pre-wrap',
        message.text === '' && 'text-muted-foreground'
      )}
    >
      {message.text === '' ? 'This message has no text.' : message.text}
    </p>
  )

  if (message.state === 'queued') {
    return isSendingTooLong(message, now) ? (
      <StuckActions message={message} onGivenUp={onRetried} />
    ) : (
      <p className="text-sm text-muted-foreground" role="status">
        Sending…
      </p>
    )
  }

  if (!message.isParsed) {
    return (
      <div className="flex flex-col items-start gap-2">
        <p className="text-sm">This message could not be displayed.</p>
        {originalLink}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-3">
      {message.state === 'failed' ? (
        <div
          className="flex flex-col gap-3 rounded-md border border-red-300 bg-red-50 p-3 text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100"
          role="alert"
        >
          <p className="text-sm">{failureText(message, failureNotice)}</p>

          <FailedActions message={message} onRetried={onRetried} />
        </div>
      ) : null}

      {message.html !== null && message.html !== '' ? (
        <HtmlFrame
          html={message.html}
          title={`Message from ${senderLabel(message).name}`}
          unsafe={
            <div className="flex flex-col items-start gap-2">
              <p className="text-sm text-muted-foreground">
                This message could not be displayed safely. Showing its text
                instead.
              </p>
              {textBody}
              {originalLink}
            </div>
          }
        />
      ) : (
        textBody
      )}

      {message.isTruncated ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-sm text-muted-foreground">
            This message is too large to show in full.
          </p>
          {originalLink}
        </div>
      ) : null}
    </div>
  )
}

function MessageTime({ now, value }: { now: Date; value: string }) {
  return (
    <time
      className="shrink-0 text-xs text-muted-foreground tabular-nums"
      dateTime={value}
      title={fullTime(value)}
    >
      {Number.isNaN(new Date(value).getTime())
        ? ''
        : formatThreadTime(value, { now })}
    </time>
  )
}

function senderLabel(message: Message): { address: string; name: string } {
  return {
    address: message.from.address,
    name: message.from.name ?? message.from.address
  }
}

function senderText(message: Message): string {
  return message.from.name === null
    ? message.from.address
    : `${message.from.name} <${message.from.address}>`
}

function snippet(message: Message): string {
  const text = message.text.replaceAll(/\s+/g, ' ').trim()

  return text === '' ? 'No text' : text.slice(0, 120)
}
