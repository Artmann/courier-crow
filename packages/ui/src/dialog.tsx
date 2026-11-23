import { useEffect, useId, useRef } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'

type DialogProps = {
  // The buttons. The first one gets the focus when the dialog opens.
  children: ReactNode
  description: string
  onClose: () => void
  open: boolean
  title: string
}

const focusable = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

// A modal dialog. Focus moves into it when it opens, stays inside while it is
// open and goes back to where it was when it closes. Escape closes it.
export function Dialog({
  children,
  description,
  onClose,
  open,
  title
}: DialogProps) {
  if (!open) {
    return null
  }

  return (
    <OpenDialog description={description} onClose={onClose} title={title}>
      {children}
    </OpenDialog>
  )
}

function OpenDialog({
  children,
  description,
  onClose,
  title
}: Omit<DialogProps, 'open'>) {
  const descriptionId = useId()
  const titleId = useId()
  const panel = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const previous = document.activeElement

    panel.current?.querySelector<HTMLElement>(focusable)?.focus()

    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) {
        previous.focus()
      }
    }
  }, [])

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation()
      onClose()

      return
    }

    if (event.key !== 'Tab' || panel.current === null) {
      return
    }

    const elements = [
      ...panel.current.querySelectorAll<HTMLElement>(focusable)
    ]
    const first = elements[0]
    const last = elements.at(-1)

    if (first === undefined || last === undefined) {
      return
    }

    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-foreground/40 p-4 sm:items-center"
      onKeyDown={handleKeyDown}
      role="presentation"
    >
      <div
        aria-describedby={descriptionId}
        aria-labelledby={titleId}
        aria-modal="true"
        className="flex w-full max-w-md flex-col gap-4 rounded-lg border border-border bg-surface p-5 text-foreground shadow-lg"
        ref={panel}
        role="dialog"
      >
        <div className="flex flex-col gap-1.5">
          <h2 className="text-base font-semibold" id={titleId}>
            {title}
          </h2>

          <p className="text-sm text-muted-foreground" id={descriptionId}>
            {description}
          </p>
        </div>

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          {children}
        </div>
      </div>
    </div>
  )
}
