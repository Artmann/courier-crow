import { formatSize } from '@couriercrow/core/mail-rules'
import { Paperclip, X } from 'lucide-react'

import { largestFilesInMebibytes } from './compose-helpers'
import type { UploadEntry } from './use-attachments'

type AttachedFilesProps = {
  entries: UploadEntry[]
  limitError: string | null
  onRemove: (key: string) => void
}

// The form is the drop zone for files; see compose-form.tsx.
export function AttachFilesButton({ onAdd }: { onAdd: (files: File[]) => void }) {
  return (
    <label
      className="inline-flex size-11 cursor-pointer items-center justify-center rounded-md text-soft hover:bg-muted hover:text-foreground has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent md:size-7"
      title={`Attach files, or drop them here. Up to ${largestFilesInMebibytes} MiB in total.`}
    >
      <Paperclip aria-hidden="true" className="size-4" strokeWidth={1.5} />
      <span className="sr-only">Attach files</span>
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
  )
}

// The files of a message being written, with their upload progress. Each one
// can be removed.
export function AttachedFiles({ entries, limitError, onRemove }: AttachedFilesProps) {
  if (limitError === null && entries.length === 0) {
    return null
  }

  return (
    <div className="flex flex-col gap-2">
      {limitError === null ? null : (
        <p className="text-sm text-red-700 dark:text-red-300" role="alert">
          {limitError}
        </p>
      )}

      {entries.length > 0 ? (
        <ul aria-label="Attached files" className="flex flex-col gap-1">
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
