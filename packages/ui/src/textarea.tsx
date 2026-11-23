import type { ComponentProps } from 'react'

import { cn } from './utils'

export function Textarea({ className, ...props }: ComponentProps<'textarea'>) {
  return (
    <textarea
      className={cn(
        'min-h-32 w-full resize-y rounded-md border border-border bg-surface px-3 py-2 text-base text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-accent md:text-sm',
        className
      )}
      {...props}
    />
  )
}
