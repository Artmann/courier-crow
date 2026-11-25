import { cn } from '@couriercrow/ui'
import { Link } from 'react-router'

import type { ThreadSummary } from '../api/types'
import { threadPath } from '../paths'
import { formatParticipants, formatThreadTime } from './format-thread'

type ThreadListItemProps = {
  address: string
  now: Date
  thread: ThreadSummary
}

export function ThreadListItem({ address, now, thread }: ThreadListItemProps) {
  const isUnread = !thread.isRead

  return (
    <Link
      className="flex min-h-16 gap-3 border-b border-border px-4 py-2.5 outline-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
      to={threadPath(address, thread.id)}
    >
      <span className="flex w-2 shrink-0 justify-center pt-2">
        {isUnread ? (
          <span
            aria-label="Unread"
            className="size-2 rounded-full bg-accent"
            role="img"
          />
        ) : null}
      </span>

      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-baseline gap-2">
          <span
            className={cn(
              'min-w-0 flex-1 truncate text-sm',
              isUnread ? 'font-semibold text-foreground' : 'text-foreground'
            )}
          >
            {formatParticipants(thread.participants)}
          </span>

          <time
            className={cn(
              'shrink-0 text-xs tabular-nums',
              isUnread ? 'font-medium text-accent-text' : 'text-muted-foreground'
            )}
            dateTime={thread.lastMessageAt}
          >
            {formatThreadTime(thread.lastMessageAt, { now })}
          </time>
        </span>

        <span
          className={cn(
            'truncate text-sm',
            isUnread ? 'text-foreground' : 'text-muted-foreground'
          )}
        >
          {thread.subject}
        </span>
      </span>
    </Link>
  )
}
