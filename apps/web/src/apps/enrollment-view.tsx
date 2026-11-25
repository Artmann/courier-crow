import { Button, cn, Skeleton } from '@couriercrow/ui'
import { ChevronLeft } from 'lucide-react'
import { useState } from 'react'
import { Link, useParams } from 'react-router'
import invariant from 'tiny-invariant'

import { useEnrollment } from '../api/queries'
import type { EnrollmentDetails, EnrollmentStep } from '../api/types'
import { appSeriesPath } from '../paths'
import { HtmlFrame } from '../threads/html-frame'
import {
  enrollmentStateLabel,
  fullTime,
  stepStateLabel,
  stepStateTone
} from './series-state'

type Tab = 'html' | 'text'

export function EnrollmentView() {
  const { id, name } = useParams()

  invariant(name, 'The route always has an app name.')
  invariant(id, 'The route always has an enrolment id.')

  return <EnrollmentContent id={id} key={id} name={name} />
}

function EnrollmentContent({ id, name }: { id: string; name: string }) {
  const enrollment = useEnrollment(name, id)

  return (
    <div className="flex min-h-full flex-col bg-background">
      <div className="border-b border-border bg-surface">
        <Link
          className="inline-flex min-h-12 items-center gap-1 px-3 text-sm font-medium text-accent-text outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset md:min-h-10 md:px-5"
          to={appSeriesPath(name)}
        >
          <ChevronLeft aria-hidden="true" className="size-4" />
          Back to the series of {name}
        </Link>
      </div>

      {enrollment.isPending ? (
        <div aria-busy="true" aria-label="Loading the enrolment" className="flex flex-col gap-3 p-4 md:p-6" role="status">
          <Skeleton className="h-6 w-1/2" />
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : null}

      {enrollment.isError ? (
        <div className="flex flex-col items-start gap-3 p-4 md:p-6" role="alert">
          <p className="text-sm">{enrollment.error.message}</p>

          <Button
            onClick={() => {
              void enrollment.refetch()
            }}
            variant="outline"
          >
            Try again
          </Button>
        </div>
      ) : null}

      {enrollment.isSuccess ? <Details enrollment={enrollment.data} /> : null}
    </div>
  )
}

function Details({ enrollment }: { enrollment: EnrollmentDetails }) {
  const details: [string, string][] = [
    ['To', enrollment.to],
    ['Key', enrollment.key],
    ['State', enrollmentStateLabel(enrollment.state)],
    ['Enrolled', fullTime(enrollment.createdAt)]
  ]

  return (
    <article className="flex flex-col gap-4 p-4 md:p-6">
      <h2 className="text-lg font-semibold break-words">{enrollment.series}</h2>

      <ul aria-label="Details" className="flex flex-col gap-2 text-sm sm:gap-1">
        {details.map(([label, value]) => (
          <li className="flex flex-col sm:flex-row sm:gap-4" key={label}>
            <span className="shrink-0 text-muted-foreground sm:w-32">{label}</span>
            <span className="min-w-0 wrap-anywhere">{value}</span>
          </li>
        ))}
      </ul>

      {enrollment.isBodyExpired ? (
        <p className="text-sm text-muted-foreground">
          The content of this enrolment is no longer stored.
        </p>
      ) : null}

      <ol aria-label="Steps" className="flex flex-col gap-4">
        {enrollment.steps.map((step) => (
          <li className="flex flex-col gap-3 rounded-md border border-border p-3 md:p-4" key={step.position}>
            <Step
              isBodyExpired={enrollment.isBodyExpired}
              series={enrollment.series}
              step={step}
            />
          </li>
        ))}
      </ol>
    </article>
  )
}

function Step({
  isBodyExpired,
  series,
  step
}: {
  isBodyExpired: boolean
  series: string
  step: EnrollmentStep
}) {
  const hasHtml = step.html !== null && step.html !== ''
  const [tab, setTab] = useState<Tab>(hasHtml ? 'html' : 'text')

  return (
    <>
      <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:gap-3">
        <h3 className="min-w-0 flex-1 text-sm font-semibold break-words">
          {step.position}. {step.subject === '' ? '(no subject)' : step.subject}
        </h3>

        <span className="flex items-baseline gap-2 text-xs">
          <span className="text-muted-foreground tabular-nums">
            {step.sentAt === null ? 'Due ' : 'Sent '}
            <time dateTime={step.sentAt ?? step.dueAt}>{fullTime(step.sentAt ?? step.dueAt)}</time>
          </span>
          <span className={cn('font-medium', stepStateTone(step))} data-testid="step-state">
            {stepStateLabel(step)}
          </span>
        </span>
      </div>

      {step.state === 'failed' && step.notice !== null ? (
        <p
          className="rounded-md border border-red-300 bg-red-50 p-3 text-sm wrap-anywhere text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100"
          role="alert"
        >
          {step.notice}
        </p>
      ) : null}

      {isBodyExpired ? null : (
        <div className="flex flex-col gap-3">
          <div aria-label={`Content of step ${step.position}`} className="flex gap-1" role="tablist">
            {hasHtml ? (
              <TabButton isSelected={tab === 'html'} label="HTML" onSelect={() => setTab('html')} />
            ) : null}
            <TabButton isSelected={tab === 'text'} label="Text" onSelect={() => setTab('text')} />
          </div>

          <div role="tabpanel">
            {tab === 'html' && step.html !== null ? (
              <HtmlFrame
                html={step.html}
                title={`Step ${step.position} of ${series}`}
                unsafe={
                  <p className="text-sm text-muted-foreground">
                    This mail could not be displayed safely. Open the Text tab instead.
                  </p>
                }
              />
            ) : (
              <p
                className={cn(
                  'text-sm leading-relaxed break-words whitespace-pre-wrap',
                  (step.text ?? '') === '' && 'text-muted-foreground'
                )}
              >
                {(step.text ?? '') === '' ? 'This mail has no text.' : step.text}
              </p>
            )}
          </div>
        </div>
      )}
    </>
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
