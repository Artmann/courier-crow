import { describe, expect, it } from 'bun:test'
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router'

import type { MailboxSummary } from '../api/types'
import { renderWithProviders } from '../test-utils'
import { groupByDomain, MailboxSwitcher } from './mailbox-switcher'

const mailboxes: MailboxSummary[] = [
  { address: 'support@other.io', state: 'active', unreadCount: 1 },
  { address: 'old@acme.dev', state: 'archived', unreadCount: 0 },
  { address: 'hello@acme.dev', state: 'active', unreadCount: 3 },
  { address: 'billing@acme.dev', state: 'active', unreadCount: 0 }
]

function Location() {
  return <p data-testid="location">{useLocation().pathname}</p>
}

describe('groupByDomain', () => {
  it('sorts domains and mailboxes alphabetically with archived last', () => {
    expect(groupByDomain(mailboxes)).toEqual([
      {
        domain: 'acme.dev',
        mailboxes: [
          { address: 'billing@acme.dev', state: 'active', unreadCount: 0 },
          { address: 'hello@acme.dev', state: 'active', unreadCount: 3 },
          { address: 'old@acme.dev', state: 'archived', unreadCount: 0 }
        ]
      },
      {
        domain: 'other.io',
        mailboxes: [
          { address: 'support@other.io', state: 'active', unreadCount: 1 }
        ]
      }
    ])
  })
})

describe('MailboxSwitcher', () => {
  it('lists mailboxes grouped by domain with unread counts', () => {
    renderWithProviders(
      <MailboxSwitcher currentAddress="hello@acme.dev" mailboxes={mailboxes} />
    )

    const groups = screen.getAllByRole('group')

    expect(groups.map((group) => group.getAttribute('aria-label'))).toEqual([
      'acme.dev',
      'other.io'
    ])

    const acme = within(groups[0] as HTMLElement)
    const links = acme.getAllByRole('link')

    expect(links.map((link) => link.textContent)).toEqual([
      'billing',
      'hello3',
      'Contacts',
      'Snippets',
      'oldArchived'
    ])
    expect(links.map((link) => link.getAttribute('aria-label'))).toEqual([
      'billing@acme.dev',
      'hello@acme.dev, 3 unread',
      null,
      null,
      'old@acme.dev, archived'
    ])
    expect(
      screen.getByRole('link', { name: /hello@acme.dev/ }).getAttribute('aria-current')
    ).toEqual('page')
  })

  it('links the pages of the current mailbox under it and marks the one that is open', () => {
    renderWithProviders(
      <MailboxSwitcher
        currentAddress="hello@acme.dev"
        currentPage="snippets"
        mailboxes={mailboxes}
      />
    )

    const contacts = screen.getByRole('link', { name: 'Contacts' })
    const snippets = screen.getByRole('link', { name: 'Snippets' })

    expect({
      contacts: [contacts.getAttribute('href'), contacts.getAttribute('aria-current')],
      mailbox: screen.getByRole('link', { name: /hello@acme.dev/ }).getAttribute('aria-current'),
      snippets: [snippets.getAttribute('href'), snippets.getAttribute('aria-current')]
    }).toEqual({
      contacts: ['/hello%40acme.dev/contacts', null],
      mailbox: null,
      snippets: ['/hello%40acme.dev/snippets', 'page']
    })
  })

  it('lists the apps the person views under Sent by apps, and no such group without apps', async () => {
    renderWithProviders(
      <>
        <MailboxSwitcher
          apps={[
            { domain: 'acme.dev', name: 'shop' },
            { domain: 'acme.dev', name: 'blog' }
          ]}
          currentAddress={undefined}
          currentApp="shop"
          mailboxes={mailboxes}
        />
        <Location />
      </>
    )

    const group = screen.getByRole('group', { name: 'Sent by apps' })
    const links = within(group).getAllByRole('link')

    expect(links.map((link) => link.textContent)).toEqual(['blog', 'shop'])
    expect(links.map((link) => link.getAttribute('aria-current'))).toEqual([
      null,
      'page'
    ])

    await userEvent.click(within(group).getByRole('link', { name: 'blog' }))

    expect(screen.getByTestId('location').textContent).toEqual('/apps/blog')
  })

  it('shows no apps group when the person views no app', () => {
    renderWithProviders(
      <MailboxSwitcher apps={[]} currentAddress={undefined} mailboxes={mailboxes} />
    )

    expect(screen.queryByRole('group', { name: 'Sent by apps' })).toBeNull()
  })

  it('navigates to the chosen mailbox', async () => {
    renderWithProviders(
      <>
        <MailboxSwitcher currentAddress="hello@acme.dev" mailboxes={mailboxes} />
        <Location />
      </>
    )

    await userEvent.click(screen.getByRole('link', { name: /support@other.io/ }))

    expect(screen.getByTestId('location').textContent).toEqual(
      '/support%40other.io'
    )
  })
})
