import { formatSize } from '@couriercrow/core/mail-rules'
import { cn } from '@couriercrow/ui'
import { Paperclip, X } from 'lucide-react'
import { useState } from 'react'

import { largestFilesInMebibytes } from './compose-helpers'
import type { UploadEntry } from './use-attachments'

type AttachmentPickerProps = {
  entries: UploadEntry[]
  limitError: string | null
  onAdd: (files: File[]) => void
  onRemove: (key: string) => void
}

// The files of a message being written: a picker, a drop zone and the list of
// files with their upload progress. Each file can be removed.
export function AttachmentPicker({
  entries,
  limitError,
  onAdd,
  onRemove
}: AttachmentPickerProps) {
  const [dragging, setDragging] = useState(false)

  return (
    <div
      className={cn(
        'flex flex-col gap-2 rounded-md border border-dashed border-border p-3',
        dragging && 'border-accent bg-accent-soft'
      )}
      onDragLeave={() => {
        setDragging(false)
      }}
      onDragOver={(event) => {
        event.preventDefault()
        setDragging(true)
      }}
      onDrop={(event) => {
        event.preventDefault()
        setDragging(false)
        onAdd([...event.dataTransfer.files])
      }}
    >
      <label className="inline-flex min-h-11 w-fit cursor-pointer items-center gap-2 rounded-md border border-border bg-surface px-3 text-sm font-medium has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent hover:bg-muted md:min-h-9">
        <Paperclip aria-hidden="true" className="size-4" />
        Attach files
        <input
          className="sr-only"
          multiple
          onChange={(event) => {
            onAdd([...(event.target.files ?? [])])
            event.target.value = ''
          }}
          type="file"
        />
      </label>

      <p className="text-xs text-muted-foreground">
        Or drop files here. Up to {largestFilesInMebibytes} MiB of files in
        total.
      </p>

      {limitError === null ? null : (
        <p className="text-sm text-red-700 dark:text-red-300" role="alert">
          {limitError}
        </p>
      )}

      {entries.length > 0 ? (
        <ul aria-label="Attached files" className="flex flex-col gap-2">
          {entries.map((entry) => (
            <li
              className="flex items-center gap-2 rounded-md bg-muted px-3 py-1.5 text-sm"
              key={entry.key}
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{entry.filename}</span>

                <span className="text-xs text-muted-foreground">
                  {formatSize(entry.sizeInBytes)}
                  {entry.attachment === null && entry.error === null
                    ? ' · Uploading…'
                    : ''}
                </span>

                {entry.attachment === null && entry.error === null ? (
                  <progress
                    aria-label={`Uploading ${entry.filename}`}
                    className="h-1.5 w-full"
                    max={1}
                    value={entry.progress}
                  />
                ) : null}

                {entry.error === null ? null : (
                  <span
                    className="text-xs text-red-700 dark:text-red-300"
                    role="alert"
                  >
                    {entry.error}
                  </span>
                )}
              </span>

              <button
                aria-label={`Remove ${entry.filename}`}
                className="inline-flex size-11 shrink-0 items-center justify-center rounded-md outline-none hover:bg-border focus-visible:ring-2 focus-visible:ring-accent md:size-8"
                onClick={() => {
                  onRemove(entry.key)
                }}
                type="button"
              >
                <X aria-hidden="true" className="size-4" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
