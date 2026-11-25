import { cn } from '@couriercrow/ui'
import { Link } from 'react-router'

import { appPath, appSeriesPath, appUnsubscribedPath } from '../paths'
import { AppLog } from './app-log'
import { SeriesList } from './series-list'
import { UnsubscribedList } from './unsubscribed-list'

export type AppTab = 'sent' | 'series' | 'unsubscribed'

type AppPageProps = {
  name: string
  tab: AppTab
}

// One app: the mail it sent, its series and the addresses that unsubscribed,
// as tabs that are links, so each has its own address.
export function AppPage({ name, tab }: AppPageProps) {
  const tabs: { label: string; path: string; value: AppTab }[] = [
    { label: 'Sent', path: appPath(name), value: 'sent' },
    { label: 'Series', path: appSeriesPath(name), value: 'series' },
    { label: 'Unsubscribed', path: appUnsubscribedPath(name), value: 'unsubscribed' }
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <nav
        aria-label={name}
        className="flex gap-1 overflow-x-auto border-b border-border px-3 pt-3 md:px-6"
      >
        {tabs.map((item) => (
          <Link
            aria-current={item.value === tab ? 'page' : undefined}
            className={cn(
              'inline-flex min-h-11 shrink-0 items-center border-b-2 px-3 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-accent md:min-h-9',
              item.value === tab
                ? 'border-accent text-accent-text'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            )}
            key={item.value}
            to={item.path}
          >
            {item.label}
          </Link>
        ))}
      </nav>

      {tab === 'sent' ? <AppLog name={name} /> : null}
      {tab === 'series' ? <SeriesList name={name} /> : null}
      {tab === 'unsubscribed' ? <UnsubscribedList name={name} /> : null}
    </div>
  )
}
