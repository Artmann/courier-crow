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
    <div className="flex flex-col gap-1">
      <div className="flex items-start gap-2">
        <label
          className="w-16 shrink-0 pt-3 text-sm text-muted-foreground md:pt-2"
          htmlFor={inputId}
        >
          {label}
        </label>

        <div className="flex min-h-11 min-w-0 flex-1 flex-wrap items-center gap-1.5 rounded-md border border-border bg-surface px-2 py-1.5 focus-within:ring-2 focus-within:ring-accent md:min-h-9">
          {recipients.map((recipient) => (
            <span
              className="inline-flex max-w-full items-center gap-1 rounded-full bg-accent-soft py-0.5 pr-0.5 pl-2.5 text-sm text-accent-text"
              key={recipient}
            >
              <span className="truncate">{recipient}</span>

              <button
                aria-label={`Remove ${recipient} from ${label}`}
                className="inline-flex size-6 items-center justify-center rounded-full outline-none hover:bg-accent/15 focus-visible:ring-2 focus-visible:ring-accent"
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
            className="min-w-32 flex-1 bg-transparent py-1 text-base outline-none md:text-sm"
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
        className="pl-18 text-sm text-red-700 dark:text-red-300"
        id={errorId}
      >
        {error}
      </p>
    </div>
  )
}
