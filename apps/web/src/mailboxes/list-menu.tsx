import { Check } from 'lucide-react'
import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useRef } from 'react'

// A menu under a button of the list header. Escape, a press outside and Tab
// close it; the arrow keys move in it.
export function ListMenu({
  children,
  label,
  onClose,
  trigger
}: {
  children: ReactNode
  label: string
  onClose: () => void
  // The button that opened it. A press on it is its own to handle.
  trigger: RefObject<HTMLButtonElement | null>
}) {
  const menu = useRef<HTMLDivElement>(null)

  useEffect(() => {
    items(menu.current)[0]?.focus()

    function handlePointerDown(event: PointerEvent) {
      const isInside =
        event.target instanceof Node &&
        (menu.current?.contains(event.target) === true ||
          trigger.current?.contains(event.target) === true)

      if (!isInside) {
        onClose()
      }
    }

    document.addEventListener('pointerdown', handlePointerDown)

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
    }
  }, [onClose, trigger])

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault()
      onClose()
      trigger.current?.focus()

      return
    }

    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0

    if (step !== 0) {
      event.preventDefault()

      const all = items(menu.current)
      const index = all.findIndex((item) => item === document.activeElement)

      all[(index + step + all.length) % all.length]?.focus()
    }
  }

  return (
    <div
      aria-label={label}
      className="absolute top-full right-2.5 z-20 flex max-h-[70dvh] w-60 flex-col overflow-y-auto rounded-[10px] bg-raised p-1.25 shadow-popover"
      onKeyDown={handleKeyDown}
      ref={menu}
      role="menu"
    >
      {children}
    </div>
  )
}

export function ListMenuItem({
  count,
  isChecked,
  label,
  onChoose,
  type
}: {
  count?: number | undefined
  isChecked: boolean
  label: string
  onChoose: () => void
  type: 'checkbox' | 'radio'
}) {
  return (
    <button
      aria-checked={isChecked}
      className="flex min-h-11 w-full shrink-0 items-center gap-2 rounded-md px-2 text-left outline-none focus:bg-selected md:min-h-7.5"
      onClick={onChoose}
      // One row is lit at a time, for the mouse and the arrow keys alike.
      onPointerMove={(event) => {
        event.currentTarget.focus()
      }}
      role={type === 'radio' ? 'menuitemradio' : 'menuitemcheckbox'}
      type="button"
    >
      <Check
        aria-hidden="true"
        className={isChecked ? 'size-3.5 shrink-0' : 'invisible size-3.5 shrink-0'}
        strokeWidth={2}
      />

      <span className="min-w-0 flex-1 truncate">{label}</span>

      {count === undefined ? null : (
        <span className="text-xs text-muted-foreground tabular-nums">{count}</span>
      )}
    </button>
  )
}

export function ListMenuSeparator() {
  return <div className="-mx-1.25 my-1.25 shrink-0 border-t border-border" role="separator" />
}

function items(menu: HTMLElement | null): HTMLElement[] {
  return [...(menu?.querySelectorAll<HTMLElement>('button') ?? [])]
}
