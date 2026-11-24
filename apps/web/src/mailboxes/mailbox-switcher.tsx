import { cn } from '@mailbox/ui'
import { Link } from 'react-router'

import type { AppSummary, MailboxSummary } from '../api/types'
import { appPath, mailboxPath } from '../paths'

type MailboxGroup = {
  domain: string
  mailboxes: MailboxSummary[]
}

type MailboxSwitcherProps = {
  apps?: AppSummary[]
  currentAddress: string | undefined
  currentApp?: string | undefined
  mailboxes: MailboxSummary[]
  onNavigate?: () => void
}

export function groupByDomain(mailboxes: MailboxSummary[]): MailboxGroup[] {
  const groups = new Map<string, MailboxSummary[]>()

  for (const mailbox of mailboxes) {
    const domain = domainOf(mailbox.address)

    groups.set(domain, [...(groups.get(domain) ?? []), mailbox])
  }

  return [...groups.entries()]
    .sort(([first], [second]) => first.localeCompare(second))
    .map(([domain, members]) => ({
      domain,
      mailboxes: members.sort(
        (first, second) =>
          Number(first.state === 'archived') -
            Number(second.state === 'archived') ||
          first.address.localeCompare(second.address)
      )
    }))
}

export function MailboxSwitcher({
  apps = [],
  currentAddress,
  currentApp,
  mailboxes,
  onNavigate
}: MailboxSwitcherProps) {
  const sortedApps = [...apps].sort((first, second) =>
    first.name.localeCompare(second.name)
  )

  return (
    <nav aria-label="Mailboxes" className="flex flex-col gap-4 py-2">
      {groupByDomain(mailboxes).map((group) => (
        <div
          aria-label={group.domain}
          className="flex flex-col"
          key={group.domain}
          role="group"
        >
          <p
            aria-hidden="true"
            className="px-4 pb-1 text-xs font-medium tracking-wide text-muted-foreground"
          >
            {group.domain}
          </p>

          {group.mailboxes.map((mailbox) => (
            <MailboxLink
              isCurrent={mailbox.address === currentAddress}
              key={mailbox.address}
              mailbox={mailbox}
              onNavigate={onNavigate}
            />
          ))}
        </div>
      ))}

      {sortedApps.length > 0 ? (
        <div aria-label="Sent by apps" className="flex flex-col" role="group">
          <p
            aria-hidden="true"
            className="px-4 pb-1 text-xs font-medium tracking-wide text-muted-foreground"
          >
            Sent by apps
          </p>

          {sortedApps.map((app) => {
            const isCurrent = app.name === currentApp

            return (
              <Link
                aria-current={isCurrent ? 'page' : undefined}
                className={cn(
                  'flex min-h-11 items-center gap-2 px-4 text-sm outline-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset md:min-h-9',
                  isCurrent && 'bg-accent-soft font-medium text-accent'
                )}
                key={app.name}
                onClick={onNavigate}
                title={`Mail sent by ${app.name} from ${app.domain}`}
                to={appPath(app.name)}
              >
                <span className="min-w-0 flex-1 truncate">{app.name}</span>
              </Link>
            )
          })}
        </div>
      ) : null}
    </nav>
  )
}

function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1)
}

function MailboxLink({
  isCurrent,
  mailbox,
  onNavigate
}: {
  isCurrent: boolean
  mailbox: MailboxSummary
  onNavigate: (() => void) | undefined
}) {
  const [localPart = mailbox.address] = mailbox.address.split('@')

  const label = [
    mailbox.address,
    mailbox.state === 'archived' ? 'archived' : null,
    mailbox.unreadCount > 0 ? `${mailbox.unreadCount} unread` : null
  ]
    .filter((part) => part !== null)
    .join(', ')

  return (
    <Link
      aria-current={isCurrent ? 'page' : undefined}
      aria-label={label}
      className={cn(
        'flex min-h-11 items-center gap-2 px-4 text-sm outline-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset md:min-h-9',
        isCurrent && 'bg-accent-soft font-medium text-accent',
        mailbox.state === 'archived' && !isCurrent && 'text-muted-foreground'
      )}
      onClick={onNavigate}
      to={mailboxPath(mailbox.address)}
    >
      <span className="min-w-0 flex-1 truncate">{localPart}</span>

      {mailbox.state === 'archived' ? (
        <span className="rounded border border-border px-1.5 text-xs text-muted-foreground">
          Archived
        </span>
      ) : null}

      {mailbox.unreadCount > 0 ? (
        <span className="min-w-6 rounded-full bg-accent px-2 text-center text-xs font-semibold text-accent-foreground">
          {mailbox.unreadCount}
        </span>
      ) : null}
    </Link>
  )
}
