import { cn, Input } from '@couriercrow/ui'
import type { KeyboardEvent } from 'react'
import { useEffect, useId, useRef, useState } from 'react'
import { Link } from 'react-router'

import { useSnippets } from '../api/queries'
import type { Snippet } from '../api/types'
import { snippetsPath } from '../paths'

type SnippetPickerProps = {
  // The mailbox whose snippets are offered.
  address: string
  onClose: () => void
  onPick: (snippet: Snippet) => void
}

// A list of the mailbox's snippets with a search above it. The search keeps
// the focus: the arrow keys move through the list, Enter picks, Escape
// closes.
export function SnippetPicker({ address, onClose, onPick }: SnippetPickerProps) {
  const [search, setSearch] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const listId = useId()
  const optionId = useId()
  const snippets = useSnippets(address, search.trim())
  const found = snippets.data?.pages.flatMap((page) => page.snippets) ?? []
  const active = found[Math.min(activeIndex, found.length - 1)]

  useEffect(() => {
    input.current?.focus()
  }, [])

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()

      return
    }

    if (event.key === 'Enter') {
      // Enter in a form input would send the mail.
      event.preventDefault()
      event.stopPropagation()

      if (active !== undefined) {
        onPick(active)
      }

      return
    }

    if (found.length === 0) {
      return
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex((index) => (Math.min(index, found.length - 1) + 1) % found.length)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex(
        (index) => (Math.min(index, found.length - 1) - 1 + found.length) % found.length
      )
    }
  }

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border bg-surface p-2 shadow-sm">
      <label className="sr-only" htmlFor={`${listId}-search`}>
        Find a snippet
      </label>

      <Input
        aria-activedescendant={
          active === undefined ? undefined : `${optionId}-${active.id}`
        }
        aria-autocomplete="list"
        aria-controls={listId}
        aria-expanded="true"
        autoComplete="off"
        id={`${listId}-search`}
        onChange={(event) => {
          setSearch(event.target.value)
          setActiveIndex(0)
        }}
        onKeyDown={handleKeyDown}
        placeholder="Find a snippet"
        ref={input}
        role="combobox"
        value={search}
      />

      <ul
        aria-label="Snippets"
        className="flex max-h-64 flex-col overflow-y-auto"
        id={listId}
        role="listbox"
      >
        {found.map((snippet) => (
          <li
            aria-selected={snippet === active}
            className={cn(
              'flex cursor-pointer flex-col rounded px-2 py-2 text-sm',
              snippet === active ? 'bg-accent-soft text-accent-text' : 'hover:bg-muted'
            )}
            id={`${optionId}-${snippet.id}`}
            key={snippet.id}
            onClick={() => {
              onPick(snippet)
            }}
            // Keeps the focus in the search while the pointer picks.
            onMouseDown={(event) => {
              event.preventDefault()
            }}
            role="option"
          >
            <span className="font-medium">{snippet.name}</span>

            <span className="truncate text-muted-foreground">
              {snippet.text.split('\n')[0]}
            </span>
          </li>
        ))}
      </ul>

      <p aria-live="polite" className="px-2 text-sm text-muted-foreground" role="status">
        {snippets.isError ? (
          snippets.error.message
        ) : snippets.data === undefined ? (
          'Loading snippets…'
        ) : found.length > 0 ? (
          ''
        ) : search.trim() === '' ? (
          <>
            This mailbox has no snippets yet.{' '}
            <Link
              className="font-medium text-accent-text underline underline-offset-2"
              to={snippetsPath(address)}
            >
              Add snippets
            </Link>
          </>
        ) : (
          `No snippet matches “${search.trim()}”.`
        )}
      </p>
    </div>
  )
}
