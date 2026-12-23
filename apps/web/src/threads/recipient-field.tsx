import { cn } from '@couriercrow/ui'
import { X } from 'lucide-react'
import type { KeyboardEvent, Ref } from 'react'
import { useId } from 'react'

import { commitRecipients } from './compose-helpers'

type RecipientFieldProps = {
  // The message to show under the field, if any.
  error: string | null
  inputRef?: Ref<HTMLInputElement>
  label: string
  // Called when the typed text turns into recipients, or fails to. "text" is
  // what stays in the input.
  onCommit: (result: {
    error: string | null
    recipients: string[]
    text: string
  }) => void
  onTextChange: (text: string) => void
  recipients: string[]
  text: string
}

// A list of email addresses as chips with an input after them. Comma,
// semicolon, Enter and leaving the field turn the typed text into chips.
export function RecipientField({
  error,
  inputRef,
  label,
  onCommit,
  onTextChange,
  recipients,
  text
}: RecipientFieldProps) {
  const errorId = useId()
  const inputId = useId()

  function commit(value: string) {
    onCommit(commitRecipients(recipients, value))
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey) {
      event.preventDefault()
      commit(text)
    }

    if (event.key === 'Backspace' && text === '' && recipients.length > 0) {
      onCommit({
        error: null,
        recipients: recipients.slice(0, -1),
        text: ''
      })
    }
  }

  return (
    <div className="flex flex-col">
      <div className="flex items-start gap-2 pr-1.5 pl-3.5">
        <label
          className="w-12 shrink-0 pt-3 text-muted-foreground md:pt-2.5"
          htmlFor={inputId}
        >
          {label}
        </label>

        <div className="flex min-h-11 min-w-0 flex-1 flex-wrap items-center gap-1 py-1.5 md:min-h-10">
          {recipients.map((recipient) => (
            <span
              className="inline-flex max-w-full items-center gap-0.5 rounded-md bg-selected pl-2"
              key={recipient}
            >
              <span className="truncate">{recipient}</span>

              <button
                aria-label={`Remove ${recipient} from ${label}`}
                className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-accent md:size-6"
                onClick={() => {
                  onCommit({
                    error: null,
                    recipients: recipients.filter(
                      (other) => other !== recipient
                    ),
                    text
                  })
                }}
                type="button"
              >
                <X aria-hidden="true" className="size-3.5" />
              </button>
            </span>
          ))}

          <input
            aria-describedby={error === null ? undefined : errorId}
            aria-invalid={error !== null}
            autoCapitalize="none"
            autoComplete="off"
            // Empty, it stays beside the last chip; with text it needs room.
            className={cn(
              'flex-1 bg-transparent py-1 text-base outline-none md:text-sm',
              text === '' ? 'min-w-4' : 'min-w-32'
            )}
            id={inputId}
            inputMode="email"
            onBlur={() => {
              if (text.trim() !== '') {
                commit(text)
              }
            }}
            onChange={(event) => {
              const value = event.target.value

              if (/[,;\n]/.test(value)) {
                commit(value)
              } else {
                onTextChange(value)
              }
            }}
            onKeyDown={handleKeyDown}
            ref={inputRef}
            spellCheck={false}
            type="text"
            value={text}
          />
        </div>
      </div>

      <p
        aria-live="polite"
        className="pr-3.5 pb-2 pl-17.5 text-red-700 empty:hidden dark:text-red-300"
        id={errorId}
      >
        {error}
      </p>
    </div>
  )
}
