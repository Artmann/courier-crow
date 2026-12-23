import { describe, expect, it } from 'bun:test'

import type { ThreadSummary } from '../api/types'
import {
  defaultInboxState,
  groupThreads,
  type InboxState,
  readInboxState,
  selectThreads,
  writeInboxState
} from './inbox-state'

function thread(id: string, overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    hasAttachments: false,
    id,
    isArchived: false,
    isRead: true,
    lastMessageAt: '2026-12-23T10:00:00.000Z',
    mailbox: 'hello@acme.dev',
    messageCount: 1,
    participants: ['Sam Lee'],
    subject: 'Pricing',
    ...overrides
  }
}

const threads = [
  thread('today', { participants: ['Priya'] }),
  thread('monday', { isRead: false, lastMessageAt: '2026-12-21T10:00:00.000Z', participants: ['Leo'] }),
  thread('old', {
    hasAttachments: true,
    lastMessageAt: '2026-12-01T10:00:00.000Z',
    mailbox: 'billing@acme.dev',
    participants: ['Acme'],
    subject: 'Invoice'
  }),
  thread('archived', { isArchived: true, lastMessageAt: '2026-12-22T10:00:00.000Z' })
]

function select(state: Partial<InboxState>, options?: Parameters<typeof selectThreads>[2]) {
  return selectThreads(threads, { ...defaultInboxState, ...state }, options).map(({ id }) => id)
}

describe('selectThreads', () => {
  it('filters by view, mailbox and attachment', () => {
    expect({
      archived: select({ view: 'archived' }),
      attachments: select({ hasAttachments: true }),
      inbox: select({}),
      mailbox: select({ mailboxes: ['billing@acme.dev'] }),
      openStaysUnderUnread: select({ view: 'unread' }, { openId: 'today' }),
      unread: select({ view: 'unread' })
    }).toEqual({
      archived: ['archived'],
      attachments: ['old'],
      inbox: ['today', 'monday', 'old'],
      mailbox: ['old'],
      openStaysUnderUnread: ['today', 'monday'],
      unread: ['monday']
    })
  })

  it('sorts by time and by sender', () => {
    expect({ oldest: select({ sort: 'oldest' }), sender: select({ sort: 'sender' }) }).toEqual({
      oldest: ['old', 'monday', 'today'],
      sender: ['old', 'monday', 'today']
    })
  })

  it('finds its own matches and adds what the API found, in the same view only', () => {
    const elsewhere = thread('elsewhere', { lastMessageAt: '2020-01-01T10:00:00.000Z' })

    expect({
      own: select({ search: 'INVOICE' }),
      withApi: select(
        { search: 'invoice' },
        { searchMatches: [elsewhere, thread('monday'), thread('archived')] }
      )
    }).toEqual({ own: ['old'], withApi: ['monday', 'old', 'elsewhere'] })
  })
})

describe('groupThreads', () => {
  it('groups by age, and not at all by sender', () => {
    const now = new Date('2026-12-23T12:00:00.000Z')
    const labels = (sort: InboxState['sort']) =>
      groupThreads(selectThreads(threads, { ...defaultInboxState, sort }), sort, now).map(
        ({ label, threads: members }) => [label, members.length]
      )

    expect({ newest: labels('newest'), sender: labels('sender') }).toEqual({
      newest: [
        ['Today', 1],
        ['This week', 1],
        ['Earlier', 1]
      ],
      sender: [[null, 3]]
    })
  })
})

describe('the inbox state in the URL', () => {
  it('reads what it wrote and leaves other parameters alone', () => {
    const state: InboxState = {
      hasAttachments: true,
      mailboxes: ['hello@acme.dev', 'billing@acme.dev'],
      search: 'a & b',
      sort: 'oldest',
      view: 'unread'
    }
    const written = writeInboxState(state, new URLSearchParams('to=x&filter=archived'))

    expect({
      empty: writeInboxState(defaultInboxState).toString(),
      other: written.get('to'),
      state: readInboxState(written)
    }).toEqual({ empty: '', other: 'x', state })
  })

  it('takes what it does not know as the default', () => {
    expect(readInboxState(new URLSearchParams('filter=nope&sort=nope'))).toEqual(defaultInboxState)
  })
})
