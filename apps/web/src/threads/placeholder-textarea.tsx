import { findPlaceholders } from '@mailbox/core/mail-rules'
import { cn, Textarea } from '@mailbox/ui'
import type { ComponentProps, ReactNode } from 'react'
import { useRef } from 'react'

type PlaceholderTextareaProps = ComponentProps<'textarea'> & {
  // What the textarea holds now, to draw the highlights under it.
  text: string
}

// A textarea that marks every {{…}} left in its text. A copy of the text, in
// the same font, padding and wrapping, sits under the transparent textarea
// with the placeholders on a coloured background; it scrolls with it. The
// structure never changes, so the textarea keeps the focus while the
// highlights come and go.
export function PlaceholderTextarea({
  className,
  onScroll,
  text,
  ...props
}: PlaceholderTextareaProps) {
  const backdrop = useRef<HTMLDivElement>(null)
  const placeholders = findPlaceholders(text)
  const parts: ReactNode[] = []
  let position = 0

  for (const placeholder of placeholders) {
    parts.push(text.slice(position, placeholder.start))
    parts.push(
      <mark
        className="rounded-sm bg-amber-200 text-transparent dark:bg-amber-500/40"
        data-placeholder=""
        key={placeholder.start}
      >
        {placeholder.text}
      </mark>
    )
    position = placeholder.end
  }

  // A text that ends in a line break needs one more line to keep the height.
  parts.push(`${text.slice(position)}\n`)

  return (
    <div className="relative rounded-md bg-surface">
      <div
        aria-hidden="true"
        className={cn(
          'pointer-events-none absolute inset-0 overflow-hidden rounded-md border border-transparent px-3 py-2 text-base break-words whitespace-pre-wrap text-transparent md:text-sm',
          className
        )}
        ref={backdrop}
      >
        {placeholders.length === 0 ? null : parts}
      </div>

      <Textarea
        className={cn('relative bg-transparent', className)}
        onScroll={(event) => {
          if (backdrop.current !== null) {
            backdrop.current.scrollTop = event.currentTarget.scrollTop
          }

          onScroll?.(event)
        }}
        {...props}
      />
    </div>
  )
}
