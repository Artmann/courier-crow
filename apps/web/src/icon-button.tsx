import { cn } from '@couriercrow/ui'
import type { LucideIcon } from 'lucide-react'
import type { ComponentProps } from 'react'
import { Link } from 'react-router'

type IconProps = {
  icon: LucideIcon
  label: string
  // The key that does the same, shown in the tooltip.
  shortcut?: string
}

export const iconButtonClassName =
  'group/icon relative inline-flex size-11 shrink-0 items-center justify-center rounded-md text-soft outline-none hover:bg-selected hover:text-foreground focus-visible:ring-2 focus-visible:ring-accent aria-expanded:bg-selected aria-expanded:text-foreground md:size-7'

export function IconButton({
  className,
  icon: Icon,
  isMarked = false,
  label,
  shortcut,
  ...props
}: ComponentProps<'button'> & IconProps & { isMarked?: boolean }) {
  return (
    <button
      aria-keyshortcuts={shortcut}
      aria-label={label}
      className={cn(iconButtonClassName, className)}
      type="button"
      {...props}
    >
      <Icon aria-hidden="true" className="size-4" strokeWidth={1.5} />

      {isMarked ? (
        <span
          aria-hidden="true"
          className="absolute top-2.5 right-2.5 size-1.5 rounded-full bg-accent-text ring-2 ring-background md:top-1 md:right-1"
        />
      ) : null}

      <Tooltip label={label} shortcut={shortcut} />
    </button>
  )
}

export function IconLink({
  className,
  icon: Icon,
  label,
  shortcut,
  ...props
}: ComponentProps<typeof Link> & IconProps) {
  return (
    <Link
      aria-keyshortcuts={shortcut}
      aria-label={label}
      className={cn(iconButtonClassName, className)}
      {...props}
    >
      <Icon aria-hidden="true" className="size-4" strokeWidth={1.5} />

      <Tooltip label={label} shortcut={shortcut} />
    </Link>
  )
}

function Tooltip({ label, shortcut }: { label: string; shortcut: string | undefined }) {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute top-full right-0 z-30 mt-1.5 hidden rounded-md bg-raised px-2 py-1 text-xs whitespace-nowrap text-foreground opacity-0 shadow-popover transition-opacity group-hover/icon:opacity-100 group-hover/icon:delay-350 group-focus-visible/icon:opacity-100 group-aria-expanded/icon:hidden md:block"
    >
      {label}
      {shortcut === undefined ? null : (
        <kbd className="ml-2 font-sans text-muted-foreground">{shortcut.toUpperCase()}</kbd>
      )}
    </span>
  )
}
