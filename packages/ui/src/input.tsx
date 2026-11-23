import type { ComponentProps } from 'react'

import { cn } from './utils'

export function Input({ className, type, ...props }: ComponentProps<'input'>) {
  return (
    <input
      className={cn(
        'min-h-11 w-full rounded-md border border-border bg-surface px-3 text-base text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-accent md:min-h-9 md:text-sm',
        className
      )}
      type={type ?? 'text'}
      {...props}
    />
  )
}
