import { stuckAfterMilliseconds } from '@couriercrow/core/mail-rules'
import { Button, cn, Dialog } from '@couriercrow/ui'
import { ChevronDown } from 'lucide-react'
import { useState } from 'react'

import { discardDraft, giveUpMessage, retryMessage } from '../api/actions'
import { ApiError } from '../api/client'
import type {
  Authentication,
  DeliveryProblem,
  Message,
  OutgoingMessage
} from '../api/types'
import { DeliveryProblems, sentLabel } from '../delivery/delivery-problems'
import { formatThreadTime } from '../mailboxes/format-thread'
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
  message,
  now,
  onDraftDiscarded,
  onEditDraft,
  onRetried,
  onToggle
}: MessageCardProps) {
  const [isDetailsOpen, setIsDetailsOpen] = useState(false)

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
  // Mail laid out with tables, such as a receipt or a newsletter, gets more
  // room. Lines of plain writing stay short enough to read.
  const isWide = isExpanded && /<table/i.test(message.html ?? '')

  return (
    <article
      aria-label={`Message from ${sender.name}`}
      className={cn(
        'group/message grid grid-cols-[24px_minmax(0,1fr)] gap-x-3 outline-none',
        isExpanded ? 'pb-8' : 'pb-4',
        isWide ? 'max-w-240' : 'max-w-170'
      )}
      data-message={message.id}
      tabIndex={-1}
    >
      <span
        aria-hidden="true"
        className={cn(
          'flex size-6 items-center justify-center rounded-full text-[9.5px] font-semibold tracking-[0.01em]',
          message.state === 'received'
            ? 'bg-selected text-soft'
            : 'bg-accent text-accent-foreground'
        )}
      >
        {initials(sender.name)}
      </span>

      <div className="min-w-0">
        <div className="flex min-h-6 items-center gap-2">
          <button
            aria-expanded={isExpanded}
            className="relative flex min-w-0 flex-1 items-baseline gap-2 rounded-sm text-left leading-6 outline-none after:absolute after:-inset-y-2.5 after:inset-x-0 focus-visible:ring-2 focus-visible:ring-accent md:after:inset-y-0"
            onClick={onToggle}
            type="button"
          >
            <span className="max-w-[70%] shrink-0 truncate font-[550]">{sender.name}</span>

            <span className="min-w-0 truncate text-muted-foreground">
              {isExpanded
                ? sender.address === sender.name
                  ? ''
                  : sender.address
                : snippet(message)}
            </span>
          </button>

          {isExpanded ? (
            <button
              aria-expanded={isDetailsOpen}
              aria-label="Details"
              className="relative inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none group-hover/message:opacity-100 after:absolute after:-inset-2.5 hover:bg-selected hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent aria-expanded:opacity-100 md:opacity-0 md:after:inset-0"
              onClick={() => {
                setIsDetailsOpen((open) => !open)
              }}
              title="Details"
              type="button"
            >
              <ChevronDown
                aria-hidden="true"
                className={cn('size-3.5', isDetailsOpen && 'rotate-180')}
              />
            </button>
          ) : null}

          {message.state === 'sent' ? (
            <SentLabel problems={message.deliveryProblems ?? []} />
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
        </div>

        {isExpanded ? (
          // On a phone the mail starts under the avatar, to use the full width.
          <div className="mt-1 -ml-9 flex flex-col gap-3.5 md:ml-0">
            {isDetailsOpen ? <Details message={message} /> : null}

            {isSenderSuspicious(message) ? (
              <p
                className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100"
                role="note"
              >
                This message may not be from {message.from.address}: it failed
                the sender checks. Do not open links or attachments, or reply,
                unless you are sure who sent it.
              </p>
            ) : null}

            <DeliveryProblems problems={message.deliveryProblems ?? []} />

            <MessageBody
              failureNotice={failureNotice}
              message={message}
              now={now}
              onRetried={onRetried}
            />

            <AttachmentList attachments={message.attachments} />
          </div>
        ) : null}
      </div>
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

// DMARC decides when it has a result. Without one, a failed SPF or DKIM counts
// only when the other did not pass: forwarded mail often fails one of them.
// A check that could not run (temperror, permerror) says nothing.
function isSenderSuspicious(message: Message): boolean {
  if (message.state !== 'received' || message.authentication === null) {
    return false
  }

  const { dkim, dmarc, spf } = message.authentication

  if (dmarc === 'pass' || dmarc === 'fail') {
    return dmarc === 'fail'
  }

  return (
    dkim !== 'pass' &&
    spf !== 'pass' &&
    [dkim, spf].some((result) => result === 'fail' || result === 'softfail')
  )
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
  const authentication: Authentication | null = message.authentication

  return (
    <dl className="flex flex-col gap-1 rounded-md bg-muted px-3 py-2 text-xs leading-5">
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
        className="mb-8 flex flex-col gap-2 rounded-[10px] border border-dashed border-edge px-3.5 py-3 md:ml-9 md:max-w-161"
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
      className="mb-8 flex flex-col gap-2 rounded-[10px] border border-dashed border-edge px-3.5 py-2.5 md:ml-9 md:max-w-161"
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

function SentLabel({ problems }: { problems: readonly DeliveryProblem[] }) {
  const label = sentLabel(problems.map((problem) => problem.kind))

  return label === 'Sent' ? (
    <span
      className="shrink-0 text-xs text-muted-foreground"
      title="Accepted by Cloudflare for delivery"
    >
      {label}
    </span>
  ) : (
    <span className="shrink-0 text-xs font-medium text-amber-700 dark:text-amber-300">
      {label}
    </span>
  )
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

// The first letters of the first two words: "Priya Raman" gives PR.
function initials(name: string): string {
  return name
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => (/[\p{L}\p{N}]/u.exec(word)?.[0] ?? '').toUpperCase())
    .join('')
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
        'text-[14px] leading-[22px] tracking-[-0.006em] wrap-anywhere whitespace-pre-wrap text-foreground/90',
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
