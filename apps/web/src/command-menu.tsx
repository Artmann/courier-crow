import { cn } from '@couriercrow/ui'
import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react'

export type Command = {
  // What stands on the right: the key that does the same, or who wrote.
  hint?: string
  id: string
  label: string
  run: () => void
}

const maxOptions = 50

// Every command and every conversation behind one input. A native dialog, so
// the page behind it is inert and the focus goes back when it closes.
export function CommandMenu({
  commands,
  onClose
}: {
  commands: Command[]
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const listId = useId()
  const [index, setIndex] = useState(0)
  const [text, setText] = useState('')
  const words = text.trim().toLowerCase()
  const options = commands
    .filter(({ hint = '', label }) => `${label} ${hint}`.toLowerCase().includes(words))
    .slice(0, maxOptions)
  const chosen = Math.min(index, options.length - 1)

  useEffect(() => {
    const element = dialog.current

    element?.showModal()

    return () => {
      element?.close()
    }
  }, [])

  useEffect(() => {
    dialog.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [chosen, text])

  // Closed first, so the command finds the page as it was.
  function run(command: Command | undefined) {
    if (command !== undefined) {
      dialog.current?.close()
      onClose()
      command.run()
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter') {
      event.preventDefault()
      run(options[chosen])
    }

    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0

    if (step !== 0) {
      event.preventDefault()
      setIndex(Math.max(0, Math.min(options.length - 1, chosen + step)))
    }

    if ((event.metaKey || event.ctrlKey) && event.key === 'k') {
      event.preventDefault()
      dialog.current?.close()
      onClose()
    }
  }

  return (
    <dialog
      aria-label="Command menu"
      className="mx-auto mt-[14vh] w-140 max-w-[calc(100vw-24px)] overflow-hidden rounded-xl bg-raised text-foreground shadow-popover backdrop:bg-black/35"
      onClick={(event) => {
        if (event.target === dialog.current) {
          dialog.current.close()
        }
      }}
      onClose={() => {
        // React runs effects twice in development, which closes the dialog
        // and opens it again before this event comes.
        if (dialog.current?.open !== true) {
          onClose()
        }
      }}
      ref={dialog}
    >
      <input
        aria-activedescendant={options.length === 0 ? undefined : `${listId}-${chosen}`}
        aria-controls={listId}
        aria-expanded="true"
        aria-label="Command"
        className="h-12 w-full border-b border-border bg-transparent px-4 text-base outline-none placeholder:text-muted-foreground md:text-[15px]"
        onChange={(event) => {
          setIndex(0)
          setText(event.target.value)
        }}
        onKeyDown={handleKeyDown}
        placeholder="Type a command or find a conversation…"
        role="combobox"
        value={text}
      />

      <div className="max-h-85 overflow-y-auto p-1.5" id={listId} role="listbox">
        {options.map((command, position) => (
          <div
            aria-selected={position === chosen}
            className={cn(
              'flex min-h-11 cursor-default items-center gap-2.5 rounded-[7px] px-2.5 md:min-h-8.5',
              position === chosen && 'bg-selected'
            )}
            id={`${listId}-${position}`}
            key={command.id}
            onClick={() => {
              run(command)
            }}
            onPointerMove={() => {
              setIndex(position)
            }}
            role="option"
          >
            <span className="min-w-0 flex-1 truncate">{command.label}</span>

            {command.hint === undefined ? null : (
              <span className="max-w-[45%] truncate text-xs text-muted-foreground">
                {command.hint}
              </span>
            )}
          </div>
        ))}

        {options.length === 0 ? (
          <p className="px-2.5 py-2 text-muted-foreground">Nothing matches "{text.trim()}".</p>
        ) : null}
      </div>
    </dialog>
  )
}
