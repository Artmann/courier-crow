import { formatSize } from '@couriercrow/core/mail-rules'
import { Paperclip } from 'lucide-react'

import type { Attachment } from '../api/types'

type AttachmentListProps = {
  attachments: Attachment[]
}

export function AttachmentList({ attachments }: AttachmentListProps) {
  if (attachments.length === 0) {
    return null
  }

  return (
    <ul aria-label="Attachments" className="flex flex-wrap gap-2">
      {attachments.map((attachment) => (
        <li className="min-w-0 max-w-full" key={attachment.id}>
          <a
            className="inline-flex min-h-11 max-w-full items-center gap-2 rounded-md border border-border bg-surface px-3 text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-accent md:min-h-9"
            download={attachment.filename}
            href={`/api/attachments/${encodeURIComponent(attachment.id)}`}
          >
            <Paperclip
              aria-hidden="true"
              className="size-4 shrink-0 text-muted-foreground"
            />

            <span className="min-w-0 truncate">{attachment.filename}</span>

            <span className="shrink-0 text-xs text-muted-foreground">
              {formatSize(attachment.sizeInBytes)}
            </span>
          </a>
        </li>
      ))}
    </ul>
  )
}
