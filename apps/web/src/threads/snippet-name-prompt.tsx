import { Button, Input } from '@couriercrow/ui'
import { useId, useState } from 'react'

type SnippetNamePromptProps = {
  onFill: (name: string) => void
  onSkip: () => void
}

// Asks for the recipient's name when an inserted snippet has {{firstName}} or
// {{name}} and Courier Crow knows no name for them. The answer fills the snippet
// and is not stored anywhere.
export function SnippetNamePrompt({ onFill, onSkip }: SnippetNamePromptProps) {
  const [name, setName] = useState('')
  const id = useId()

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/40 p-3 sm:flex-row sm:items-end">
      <div className="flex flex-1 flex-col gap-1">
        <label className="text-sm font-medium" htmlFor={id}>
          What is their name?
        </label>

        <Input
          autoComplete="off"
          // The question comes right after the snippet went in, as the next
          // thing to answer.
          autoFocus
          id={id}
          onChange={(event) => {
            setName(event.target.value)
          }}
          onKeyDown={(event) => {
            // Enter in a form input would send the mail.
            if (event.key === 'Enter') {
              event.preventDefault()
              event.stopPropagation()
              onFill(name)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              onSkip()
            }
          }}
          value={name}
        />
      </div>

      <div className="flex gap-2">
        <Button
          onClick={() => {
            onFill(name)
          }}
          type="button"
        >
          Fill in
        </Button>

        <Button onClick={onSkip} type="button" variant="outline">
          Skip
        </Button>
      </div>
    </div>
  )
}
