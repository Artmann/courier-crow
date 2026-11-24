import { act } from '@testing-library/react'

import type {
  Contact,
  Me,
  Message,
  OutgoingMessage,
  Snippet,
  Thread
} from '../api/types'
import { jsonResponse, mockFetch } from '../test-utils'

export type Call = {
  body: unknown
  method: string
  path: string
}

type ServeOptions = {
  me?: Me
  // Answers the calls the defaults do not handle.
  respond?: (
    call: Call
  ) => Promise<Response | undefined> | Response | undefined
  // The snippets of every mailbox, searched in name and text as the API
  // does. None when left out.
  snippets?: Snippet[]
  thread?: () => Thread
}

export function contact(overrides: Partial<Contact> = {}): Contact {
  return {
    address: 'ada@outside.com',
    firstContactAt: '2026-11-10T09:00:00Z',
    lastMessageAt: '2026-11-12T09:00:00Z',
    lastReceivedAt: '2026-11-12T09:00:00Z',
    lastSentAt: '2026-11-10T09:00:00Z',
    name: 'Ada Lovelace',
    note: '',
    noteUpdatedAt: null,
    receivedCount: 1,
    sentCount: 1,
    status: 'replied',
    wroteFirst: 'mailbox',
    ...overrides
  }
}

export function meWith(
  mailboxes: Me['mailboxes'] = [
    { address: 'hello@acme.dev', state: 'active', unreadCount: 0 }
  ]
): Me {
  return { email: 'sam@acme.dev', mailboxes, name: 'Sam' }
}

export function message(overrides: Partial<Message> = {}): Message {
  return {
    attachments: [],
    authentication: null,
    cc: [],
    createdAt: '2020-03-01T10:42:00Z',
    failureReason: null,
    from: { address: 'sam@lee.co', name: 'Sam Lee' },
    html: null,
    id: 'm1',
    isOutcomeUncertain: false,
    isParsed: true,
    isTruncated: false,
    replyTo: [],
    rfcMessageId: null,
    sentAt: null,
    state: 'received',
    subject: 'Pricing',
    text: 'Hi, thanks for the quote.',
    to: ['hello@acme.dev'],
    ...overrides
  }
}

export function outgoing(overrides: Partial<OutgoingMessage> = {}): OutgoingMessage {
  return {
    attachments: [],
    cc: [],
    createdAt: '2020-03-01T11:00:00Z',
    failureReason: null,
    from: { address: 'hello@acme.dev', name: null },
    id: 'd1',
    isOutcomeUncertain: false,
    notice: null,
    queuedAt: null,
    rfcMessageId: null,
    sentAt: null,
    state: 'draft',
    subject: 'Re: Pricing',
    text: '',
    threadId: 't1',
    to: ['sam@lee.co'],
    ...overrides
  }
}

export function pause(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

// What happens when the reader comes back to the tab: stale queries refetch.
// Waits long enough for the refetch to finish.
export async function refocus() {
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    await pause(100)
  })
}

// Serves /api/me and the thread. Everything the person does is recorded in
// the returned list, in order.
export function serveApi(options: ServeOptions = {}): Call[] {
  const calls: Call[] = []

  mockFetch(async (url, init) => {
    const call: Call = {
      body:
        typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null,
      method: init?.method ?? 'GET',
      path: decodeURIComponent(url.pathname)
    }

    if (call.method !== 'GET' || !call.path.startsWith('/api/me')) {
      calls.push(call)
    }

    const answer = await options.respond?.(call)

    if (answer !== undefined) {
      return answer
    }

    if (call.path === '/api/me') {
      return jsonResponse(options.me ?? meWith())
    }

    if (call.method === 'GET' && /^\/api\/threads\/[^/]+$/.test(call.path)) {
      return options.thread === undefined
        ? jsonResponse({ message: 'This conversation no longer exists.' }, 404)
        : jsonResponse(options.thread())
    }

    if (call.path.endsWith('/flags')) {
      return new Response(null, { status: 204 })
    }

    if (call.path.endsWith('/threads')) {
      return jsonResponse({ nextCursor: null, threads: [] })
    }

    // Nobody is a contact, and nobody was written to today.
    if (call.method === 'GET' && /^\/api\/mailboxes\/[^/]+\/contacts\/[^/]+$/.test(call.path)) {
      return jsonResponse({ message: 'No mail with this address.' }, 404)
    }

    if (call.method === 'GET' && call.path.endsWith('/outreach-today')) {
      return jsonResponse({ newAddressesToday: 0 })
    }

    if (call.method === 'GET' && call.path.endsWith('/snippets')) {
      const search = (url.searchParams.get('search') ?? '').toLowerCase()

      return jsonResponse({
        nextCursor: null,
        snippets: (options.snippets ?? []).filter(
          (snippet) =>
            snippet.name.toLowerCase().includes(search) ||
            snippet.text.toLowerCase().includes(search)
        )
      })
    }

    return jsonResponse({ message: `No answer for ${call.method} ${call.path}.` }, 500)
  })

  return calls
}

// The calls that change something, as "METHOD /path".
export function writes(calls: Call[]): string[] {
  return calls
    .filter((call) => call.method !== 'GET')
    .map((call) => `${call.method} ${call.path}`)
}

export function thread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: 't1',
    isArchived: false,
    isRead: true,
    mailbox: 'hello@acme.dev',
    messages: [message()],
    subject: 'Pricing',
    ...overrides
  }
}
