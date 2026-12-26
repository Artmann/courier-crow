import type { MailboxSummary } from '../api/types'
import { useThreadList } from './thread-collection'

const commandKey = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K'

const shortcuts = [
  { keys: ['J', 'K'], label: 'Next and previous conversation' },
  { keys: ['C'], label: 'Compose' },
  { keys: ['/'], label: 'Search' },
  { keys: [commandKey], label: 'All commands' }
]

// Beside the list while no conversation is open: what is waiting, and the
// quickest ways on. Before the first mail it says where mail can be sent.
export function NothingOpen({ mailboxes }: { mailboxes: MailboxSummary[] }) {
  const { error, hasMore, isLoading, threads } = useThreadList()
  const active = mailboxes.filter(({ state }) => state === 'active')
  const isNew =
    !isLoading && error === null && !hasMore && threads.length === 0 && active.length > 0
  const unread = mailboxes.reduce((total, { unreadCount }) => total + unreadCount, 0)

  return (
    <main className="flex flex-1 items-center justify-center p-6">
      <div className="flex w-80 flex-col gap-6">
        {isNew ? (
          <div className="flex flex-col gap-3">
            <h2 className="text-lg font-semibold tracking-[-0.012em]">Ready for your first mail</h2>

            <p className="text-soft">
              Send one from another account to try it out. It shows up here within a minute.
            </p>

            <ul className="flex flex-col gap-1 font-medium">
              {active.map(({ address }) => (
                <li className="wrap-anywhere select-all" key={address}>
                  {address}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <h2 className="text-lg font-semibold tracking-[-0.012em]">
            {unread === 0
              ? 'Nothing unread'
              : `${unread} unread ${unread === 1 ? 'conversation' : 'conversations'}`}
          </h2>
        )}

        <dl className="flex flex-col gap-2.5">
          {shortcuts.map(({ keys, label }) => (
            <div className="flex items-center justify-between gap-4" key={label}>
              <dt className="text-muted-foreground">{label}</dt>

              <dd className="flex gap-1">
                {keys.map((key) => (
                  <kbd
                    className="flex h-5.5 min-w-5.5 items-center justify-center rounded-[5px] bg-muted px-1.5 font-sans text-[11px] font-medium text-soft"
                    key={key}
                  >
                    {key}
                  </kbd>
                ))}
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </main>
  )
}
