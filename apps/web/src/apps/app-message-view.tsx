import { Button, cn, Skeleton } from '@couriercrow/ui'
import { ChevronLeft } from 'lucide-react'
import { useState } from 'react'
import { Link, useParams } from 'react-router'
import invariant from 'tiny-invariant'

import { useAppMessage } from '../api/queries'
import type { AppMessage } from '../api/types'
import { DeliveryProblems } from '../delivery/delivery-problems'
import { appPath } from '../paths'
import { HtmlFrame } from '../threads/html-frame'
import { appStateLabel } from './app-state'

type Tab = 'html' | 'text'

export function AppMessageView() {
  const { id, name } = useParams()

  invariant(name, 'The route always has an app name.')
  invariant(id, 'The route always has a message id.')

  return <AppMessageContent id={id} key={id} name={name} />
}

function AppMessageContent({ id, name }: { id: string; name: string }) {
  const message = useAppMessage(name, id)

  return (
    <div className="flex min-h-full flex-col bg-background">
      <div className="border-b border-border bg-surface">
        <Link
          className="inline-flex min-h-12 items-center gap-1 px-3 text-sm font-medium text-accent-text outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset md:min-h-10 md:px-5"
          to={appPath(name)}
        >
          <ChevronLeft aria-hidden="true" className="size-4" />
          Back to the log of {name}
        </Link>
      </div>

      {message.isPending ? (
        <div aria-busy="true" aria-label="Loading the message" className="flex flex-col gap-3 p-4 md:p-6" role="status">
          <Skeleton className="h-6 w-1/2" />
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : null}

      {message.isError ? (
        <div className="flex flex-col items-start gap-3 p-4 md:p-6" role="alert">
          <p className="text-sm">{message.error.message}</p>

          <Button
            onClick={() => {
              void message.refetch()
            }}
            variant="outline"
          >
            Try again
          </Button>
        </div>
      ) : null}

      {message.isSuccess ? <MessageDetails message={message.data} /> : null}
    </div>
  )
}

function MessageDetails({ message }: { message: AppMessage }) {
  const hasHtml = message.html !== null && message.html !== ''
  // Mail of an app has one recipient, so one problem at most.
  const problems = message.deliveryProblems ?? []
  const [tab, setTab] = useState<Tab>(hasHtml ? 'html' : 'text')

  const details: [string, string][] = [
    ['From', message.from],
    ['To', message.to],
    ...(message.replyTo === null ? [] : [['Reply-To', message.replyTo] as [string, string]]),
    ['Template', message.templateName],
    ['Idempotency key', message.idempotencyKey],
    [
      'State',
      appStateLabel({ ...message, deliveryProblemKind: problems[0]?.kind ?? null })
    ],
    ['Created', fullTime(message.createdAt)],
    ...(message.sentAt === null ? [] : [['Sent', fullTime(message.sentAt)] as [string, string]])
  ]

  return (
    <article className="flex flex-col gap-4 p-4 md:p-6">
      <h2 className="text-lg font-semibold break-words">
        {message.subject === '' ? '(no subject)' : message.subject}
      </h2>

      <ul aria-label="Details" className="flex flex-col gap-2 text-sm sm:gap-1">
        {details.map(([label, value]) => (
          <li className="flex flex-col sm:flex-row sm:gap-4" key={label}>
            <span className="shrink-0 text-muted-foreground sm:w-32">{label}</span>
            <span className="min-w-0 wrap-anywhere">{value}</span>
          </li>
        ))}
      </ul>

      {message.state === 'failed' && message.notice !== null ? (
        <p
          className="rounded-md border border-red-300 bg-red-50 p-3 text-sm wrap-anywhere text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100"
          role="alert"
        >
          {message.notice}
        </p>
      ) : null}

      <DeliveryProblems problems={problems} />

      {message.isBodyExpired ? (
        <p className="text-sm text-muted-foreground">
          The content of this message is no longer stored.
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          <div aria-label="Content" className="flex gap-1" role="tablist">
            {hasHtml ? (
              <TabButton isSelected={tab === 'html'} label="HTML" onSelect={() => setTab('html')} />
            ) : null}
            <TabButton isSelected={tab === 'text'} label="Text" onSelect={() => setTab('text')} />
          </div>

          <div role="tabpanel">
            {tab === 'html' && message.html !== null ? (
              <HtmlFrame
                html={message.html}
                title={`Message from ${message.from}`}
                unsafe={
                  <p className="text-sm text-muted-foreground">
                    This message could not be displayed safely. Open the Text tab instead.
                  </p>
                }
              />
            ) : (
              <p
                className={cn(
                  'text-sm leading-relaxed break-words whitespace-pre-wrap',
                  (message.text ?? '') === '' && 'text-muted-foreground'
                )}
              >
                {(message.text ?? '') === '' ? 'This message has no text.' : message.text}
              </p>
            )}
          </div>
        </div>
      )}
    </article>
  )
}

function TabButton({
  isSelected,
  label,
  onSelect
}: {
  isSelected: boolean
  label: string
  onSelect: () => void
}) {
  return (
    <button
      aria-selected={isSelected}
      className={cn(
        'min-h-11 rounded-md px-4 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-accent md:min-h-8',
        isSelected ? 'bg-accent-soft text-accent-text' : 'text-muted-foreground hover:bg-muted'
      )}
      onClick={onSelect}
      role="tab"
      type="button"
    >
      {label}
    </button>
  )
}

function fullTime(value: string): string {
  const date = new Date(value)

  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}
