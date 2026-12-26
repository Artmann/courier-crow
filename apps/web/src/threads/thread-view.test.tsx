import { afterEach, describe, expect, it, jest, spyOn } from 'bun:test'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import createDOMPurify from 'dompurify'
import { JSDOM } from 'jsdom'
import { Link, useLocation } from 'react-router'

import { AppRoutes } from '../app'
import { setShowsImages } from '../image-setting'
import { jsonResponse, renderWithProviders } from '../test-utils'
import { setPurifier } from './prepare-mail-html'
import {
  forgetUnsaved,
  rememberUnsaved,
  type UnsavedDraft
} from './unsaved-drafts'
import {
  meWith,
  message,
  outgoing,
  pause,
  refocus,
  serveApi,
  thread,
  writes
} from './test-fixtures'

const originalFetch = globalThis.fetch
const sentNotice =
  'Sent. Cloudflare accepted it for delivery. If it bounces, this conversation becomes unread and says so.'

afterEach(async () => {
  // Unmounting can start a last save, which must still reach the mock. A save
  // that fails stores text, so that has to settle before the store is emptied.
  cleanup()
  await pause(30)
  Reflect.set(globalThis, 'fetch', originalFetch)
  forgetUnsaved('t1')
  setShowsImages(true)
  window.sessionStorage.clear()
})

function stored(overrides: Partial<UnsavedDraft> = {}): UnsavedDraft {
  return {
    cc: [],
    draftId: null,
    from: 'hello@acme.dev',
    isConflict: false,
    message: 'The server is busy.',
    replyToMessageId: 'm1',
    subject: 'Re: Pricing',
    text: 'Words that were not saved',
    to: ['sam@lee.co'],
    ...overrides
  }
}

function Location() {
  return <p data-testid="location">{useLocation().pathname}</p>
}

function renderThread(route = '/hello@acme.dev/t1') {
  return renderWithProviders(
    <>
      <AppRoutes />
      <Location />
    </>,
    route
  )
}

function renderThreadWithContainer(options: Parameters<typeof serveApi>[0]) {
  serveApi(options)

  return renderThread()
}

// The message itself, without the panel that repeats its details.
function inMessage() {
  return within(screen.getByRole('article'))
}

async function reply(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: /^Reply to/ }))

  return screen.getByRole('form', { name: 'New message' })
}

describe('ThreadView', () => {
  it('shows the subject, the messages and a back control', async () => {
    serveApi({ thread: () => thread() })

    renderThread()

    expect(await screen.findByRole('heading', { name: 'Pricing' })).not.toBeNull()
    expect(screen.getByText('Hi, thanks for the quote.')).not.toBeNull()
    expect(
      screen.getByRole('link', { name: 'Back to list' }).getAttribute('href')
    ).toEqual('/')
  })

  it('marks an unread thread read once, not on every refetch', async () => {
    const calls = serveApi({ thread: () => thread({ isRead: false }) })

    renderThread()

    await screen.findByRole('heading', { name: 'Pricing' })
    await waitFor(() => {
      expect(writes(calls)).toEqual(['POST /api/threads/t1/flags'])
    })

    // The mock keeps answering "unread", like a stale refetch would.
    await pause(100)

    expect(calls.filter((call) => call.method === 'POST')).toEqual([
      { body: { isRead: true }, method: 'POST', path: '/api/threads/t1/flags' }
    ])
  })

  it('does not post when the thread is read already', async () => {
    const calls = serveApi({ thread: () => thread() })

    renderThread()

    await screen.findByRole('heading', { name: 'Pricing' })
    await pause(50)

    expect(writes(calls)).toEqual([])
  })

  it('shows the error of a thread that cannot be loaded', async () => {
    serveApi()

    renderThread()

    expect(await screen.findByText('This conversation no longer exists.')).not.toBeNull()
  })

  it('archives the thread and returns to the list', async () => {
    const user = userEvent.setup()
    const calls = serveApi({ thread: () => thread() })

    renderThread()

    await user.click(await screen.findByRole('button', { name: 'Archive' }))

    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toEqual('/')
    })
    expect(calls.filter((call) => call.method === 'POST')).toEqual([
      { body: { isArchived: true }, method: 'POST', path: '/api/threads/t1/flags' }
    ])
  })

  it('offers Move to inbox for an archived thread and stays on it', async () => {
    const user = userEvent.setup()
    const calls = serveApi({ thread: () => thread({ isArchived: true }) })

    renderThread()

    await user.click(await screen.findByRole('button', { name: 'Move to inbox' }))

    await waitFor(() => {
      expect(writes(calls)).toEqual(['POST /api/threads/t1/flags'])
    })
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
      isArchived: false
    })
    expect(screen.getByTestId('location').textContent).toEqual('/hello@acme.dev/t1')
  })

  it('marks the thread unread and stays on it', async () => {
    const user = userEvent.setup()
    const calls = serveApi({ thread: () => thread() })

    renderThread()

    await user.click(await screen.findByRole('button', { name: 'Mark unread' }))

    expect(await screen.findByRole('button', { name: 'Mark read' })).not.toBeNull()
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
      isRead: false
    })
    expect(screen.getByTestId('location').textContent).toEqual('/hello@acme.dev/t1')
  })

  it('shows the error when archiving fails', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: (call) =>
        call.path.endsWith('/flags')
          ? jsonResponse({ message: 'You do not have access to hello@acme.dev.' }, 403)
          : undefined,
      thread: () => thread()
    })

    renderThread()

    await user.click(await screen.findByRole('button', { name: 'Archive' }))

    expect(await screen.findByText('You do not have access to hello@acme.dev.')).not.toBeNull()
  })

  it('opens the newest message, and closes and opens the others with their header', async () => {
    const user = userEvent.setup()

    serveApi({
      thread: () =>
        thread({
          messages: Array.from({ length: 4 }, (_, index) =>
            message({ id: `m${index}`, text: `Text ${index}` })
          )
        })
    })

    renderThread()

    await screen.findByRole('heading', { name: 'Pricing' })

    const open = () =>
      screen
        .getAllByRole('article')
        .flatMap((article, index) =>
          within(article).queryByRole('button', { name: 'Details' }) === null ? [] : [index]
        )
    const header = within(screen.getAllByRole('article')[0] as HTMLElement).getByRole('button')
    const seen = [open()]

    await user.click(header)
    seen.push(open())
    await user.click(header)
    seen.push(open())

    expect(seen).toEqual([[3], [0, 3], [3]])
  })

  it('keeps a failed message open, and the one being read when new mail comes in', async () => {
    let messages = [
      message({ id: 'm1', text: 'First' }),
      message({ failureReason: 'refused', id: 'm2', state: 'failed', text: 'Failed' }),
      message({ id: 'm3', text: 'Third' })
    ]

    serveApi({ thread: () => thread({ messages }) })
    renderThread()

    await screen.findByRole('heading', { name: 'Pricing' })

    const openCount = () => screen.getAllByRole('button', { name: 'Details' }).length

    expect(openCount()).toEqual(2)

    messages = [...messages, message({ id: 'm4', text: 'Fourth' })]
    await refocus()

    expect(openCount()).toEqual(3)
  })

  it('opens the reply with the button at the top, which an archived mailbox does not have', async () => {
    const user = userEvent.setup()

    serveApi({ thread: () => thread() })

    const { unmount } = renderThread()

    await user.click(await screen.findByRole('button', { name: 'Reply' }))

    expect(screen.getByRole('form', { name: 'New message' })).not.toBeNull()

    unmount()
    serveApi({
      me: meWith([{ address: 'hello@acme.dev', state: 'archived', unreadCount: 0 }]),
      thread: () => thread()
    })
    renderThread()

    await screen.findByRole('heading', { name: 'Pricing' })

    expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull()
  })

  it('shows an invalid date as nothing instead of failing', async () => {
    serveApi({
      thread: () => thread({ messages: [message({ createdAt: 'not a date' })] })
    })

    renderThread()

    expect(await screen.findByRole('heading', { name: 'Pricing' })).not.toBeNull()
    expect(screen.getByRole('article').querySelector('time')?.textContent).toEqual('')
  })

  it('marks a thread that was read when opened as unread once and leaves it unread', async () => {
    const user = userEvent.setup()
    let isRead = true

    const calls = serveApi({
      respond: (call) => {
        if (call.path.endsWith('/flags')) {
          isRead = Boolean(Reflect.get(Object(call.body), 'isRead'))

          return new Response(null, { status: 204 })
        }

        return undefined
      },
      thread: () => thread({ isRead })
    })

    renderThread()

    await user.click(await screen.findByRole('button', { name: 'Mark unread' }))

    await screen.findByRole('button', { name: 'Mark read' })
    await refocus()

    expect(calls.filter((call) => call.method === 'POST')).toEqual([
      { body: { isRead: false }, method: 'POST', path: '/api/threads/t1/flags' }
    ])
  })

  it('does not mark a thread read that turns unread while it is open', async () => {
    let isRead = true

    const calls = serveApi({ thread: () => thread({ isRead }) })

    renderThread()

    await screen.findByRole('heading', { name: 'Pricing' })

    isRead = false
    await refocus()
    await pause(150)

    expect(calls.filter((call) => call.method === 'POST')).toEqual([])
  })

  it('tries again once on the next refresh when marking a thread read fails', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => undefined)
    let attempts = 0

    const calls = serveApi({
      respond: (call) => {
        if (call.path.endsWith('/flags')) {
          attempts += 1

          return attempts === 1
            ? jsonResponse({ message: 'The server is busy.' }, 500)
            : new Response(null, { status: 204 })
        }

        return undefined
      },
      thread: () => thread({ isRead: false })
    })

    renderThread()

    await screen.findByRole('heading', { name: 'Pricing' })
    await waitFor(() => {
      expect(attempts).toEqual(1)
    })

    await refocus()

    await waitFor(() => {
      expect(attempts).toEqual(2)
    })

    await refocus()
    await pause(100)

    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(2)
    expect(
      log.mock.calls.filter(
        (call) => call[0] === 'The thread could not be marked read.'
      )
    ).toHaveLength(1)

    log.mockRestore()
  })

  it('shows the time with the full date as a title', async () => {
    serveApi({ thread: () => thread() })

    renderThread()

    await screen.findByRole('heading', { name: 'Pricing' })

    const time = screen.getByRole('article').querySelector('time')

    expect(time?.getAttribute('datetime')).toEqual('2020-03-01T10:42:00Z')
    expect(time?.getAttribute('title')).toEqual(
      new Date('2020-03-01T10:42:00Z').toLocaleString(undefined, {
        dateStyle: 'full',
        timeStyle: 'short'
      })
    )
  })
})

describe('Message display', () => {
  it('renders HTML in a sandboxed iframe with its remote images', async () => {
    serveApi({
      thread: () =>
        thread({
          messages: [
            message({ html: '<p>Hello</p><img alt="logo" src="https://acme.test/logo.png">' })
          ]
        })
    })

    renderThread()

    const frame = await screen.findByTitle('Message from Sam Lee')

    expect(frame.getAttribute('sandbox')).toEqual('allow-popups allow-popups-to-escape-sandbox allow-same-origin')
    expect(frame.getAttribute('srcdoc')).toContain('src="https://acme.test/logo.png"')
    expect(screen.queryByRole('button', { name: 'Show images' })).toBeNull()
  })

  it('removes remote images until they are allowed when the reader blocks images', async () => {
    const user = userEvent.setup()

    setShowsImages(false)

    serveApi({
      thread: () =>
        thread({
          messages: [
            message({
              html: '<p>Hello</p><img alt="logo" src="https://tracker.test/p.gif">'
            })
          ]
        })
    })

    renderThread()

    const frame = await screen.findByTitle('Message from Sam Lee')

    expect(frame.tagName).toEqual('IFRAME')
    expect(frame.getAttribute('sandbox')).toEqual(
      'allow-popups allow-popups-to-escape-sandbox allow-same-origin'
    )
    expect(frame.getAttribute('srcdoc')).toContain('Hello')
    expect(frame.getAttribute('srcdoc')).not.toContain('tracker.test')

    await user.click(screen.getByRole('button', { name: 'Show images' }))

    expect(screen.getByTitle('Message from Sam Lee').getAttribute('srcdoc')).toContain(
      'src="https://tracker.test/p.gif"'
    )
    expect(screen.queryByRole('button', { name: 'Show images' })).toBeNull()
  })

  it('shows the text and the original when the HTML cannot be made safe', async () => {
    setPurifier({ isSupported: false, sanitize: () => '' })

    try {
      serveApi({
        thread: () =>
          thread({
            messages: [
              message({ html: '<p>Hello</p>', id: 'm7', text: 'Plain words.' })
            ]
          })
      })

      renderThread()

      expect(
        await screen.findByText(
          'This message could not be displayed safely. Showing its text instead.'
        )
      ).not.toBeNull()
      expect(screen.getByText('Plain words.')).not.toBeNull()
      expect(screen.queryByTitle('Message from Sam Lee')).toBeNull()
      expect(
        screen.getByRole('link', { name: 'Download original' }).getAttribute('href')
      ).toEqual('/api/messages/m7/raw')
    } finally {
      setPurifier(createDOMPurify(new JSDOM('').window as never))
    }
  })

  it('has no Show images button when nothing was blocked', async () => {
    serveApi({
      thread: () => thread({ messages: [message({ html: '<p>Hello</p>' })] })
    })

    renderThread()

    await screen.findByTitle('Message from Sam Lee')

    expect(screen.queryByRole('button', { name: 'Show images' })).toBeNull()
  })

  it('shows plain text with its line breaks and no links made of URLs', async () => {
    serveApi({
      thread: () =>
        thread({
          messages: [message({ text: 'Line one\nSee https://acme.dev/pay now' })]
        })
    })

    renderThread()

    const text = await screen.findByText(/Line one/)

    expect(text.className).toContain('whitespace-pre-wrap')
    expect(text.textContent).toEqual('Line one\nSee https://acme.dev/pay now')
    expect(text.querySelector('a')).toBeNull()
  })

  it('says a message could not be displayed and links to the original', async () => {
    serveApi({
      thread: () =>
        thread({ messages: [message({ id: 'm9', isParsed: false })] })
    })

    renderThread()

    expect(await screen.findByText('This message could not be displayed.')).not.toBeNull()
    expect(
      screen.getByRole('link', { name: 'Download original' }).getAttribute('href')
    ).toEqual('/api/messages/m9/raw')
  })

  it('notes a message that is too large to show in full', async () => {
    serveApi({
      thread: () =>
        thread({ messages: [message({ id: 'm9', isTruncated: true })] })
    })

    renderThread()

    expect(
      await screen.findByText('This message is too large to show in full.')
    ).not.toBeNull()
    expect(
      screen.getByRole('link', { name: 'Download original' }).getAttribute('href')
    ).toEqual('/api/messages/m9/raw')
  })

  it('shows SPF, DKIM and DMARC under Details', async () => {
    const user = userEvent.setup()

    serveApi({
      thread: () =>
        thread({
          messages: [
            message({
              authentication: { dkim: 'fail', dmarc: null, spf: 'pass' },
              cc: ['ana@lee.co'],
              to: ['hello@acme.dev']
            })
          ]
        })
    })

    renderThread()

    await user.click(await screen.findByRole('button', { name: 'Details' }))

    expect(inMessage().getByText('SPF').parentElement?.textContent).toEqual('SPFPassed')
    expect(inMessage().getByText('DKIM').parentElement?.textContent).toEqual('DKIMFailed')
    expect(inMessage().getByText('DMARC').parentElement?.textContent).toEqual('DMARCNot checked')
    expect(inMessage().getByText('ana@lee.co')).not.toBeNull()
  })

  it('shows Not checked for all three when there is no authentication', async () => {
    const user = userEvent.setup()

    serveApi({ thread: () => thread() })

    renderThread()

    await user.click(await screen.findByRole('button', { name: 'Details' }))

    expect(inMessage().getAllByText('Not checked')).toHaveLength(3)
  })

  it('lists attachments with a size and a download link', async () => {
    serveApi({
      thread: () =>
        thread({
          messages: [
            message({
              attachments: [
                {
                  contentType: 'application/pdf',
                  filename: 'quote.pdf',
                  id: 'a1',
                  sizeInBytes: 1536
                }
              ]
            })
          ]
        })
    })

    renderThread()

    await screen.findByRole('article')

    const link = inMessage().getByRole('link', { name: /quote\.pdf/ })

    expect(link.getAttribute('href')).toEqual('/api/attachments/a1')
    expect(link.getAttribute('download')).toEqual('quote.pdf')
    expect(link.textContent).toContain('1.5 KiB')
  })

  it('shows Sending… for a queued message and no actions', async () => {
    serveApi({
      thread: () =>
        thread({
          messages: [
            message({ id: 'm1' }),
            message({
              from: { address: 'hello@acme.dev', name: null },
              id: 'm2',
              state: 'queued'
            })
          ]
        })
    })

    renderThread()

    expect(await screen.findByText('Sending…')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Send again' })).toBeNull()
  })
})

describe('Failed messages', () => {
  function failedThread(isOutcomeUncertain: boolean) {
    return thread({
      messages: [
        message({ id: 'm1' }),
        message({
          failureReason: 'the mailbox is full',
          from: { address: 'hello@acme.dev', name: null },
          id: 'm2',
          isOutcomeUncertain,
          state: 'failed',
          to: ['sam@lee.co']
        })
      ]
    })
  }

  function queuedThread(minutesAgo: number, state: 'failed' | 'queued') {
    return thread({
      messages: [
        message({ id: 'm1' }),
        message({
          from: { address: 'hello@acme.dev', name: null },
          id: 'm2',
          isOutcomeUncertain: state === 'failed',
          queuedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
          state,
          to: ['sam@lee.co']
        })
      ]
    })
  }

  it('offers to stop waiting for a message that has been sending for more than 5 minutes', async () => {
    const user = userEvent.setup()
    let state: 'failed' | 'queued' = 'queued'
    const calls = serveApi({
      respond: (call) => {
        if (call.path === '/api/messages/m2/give-up') {
          state = 'failed'

          return jsonResponse(
            outgoing({
              id: 'm2',
              isOutcomeUncertain: true,
              notice:
                'We could not confirm that the message to sam@lee.co was sent. Check with the recipient before sending it again.',
              state: 'failed'
            })
          )
        }

        return undefined
      },
      thread: () => queuedThread(6, state)
    })

    renderThread()

    expect(
      await screen.findByText(
        'This message has been sending for a while. It may or may not have been sent.'
      )
    ).not.toBeNull()

    await user.click(screen.getByRole('button', { name: 'Stop waiting' }))

    expect(
      await screen.findByText(
        'We could not confirm that the message to sam@lee.co was sent. Check with the recipient before sending it again.'
      )
    ).not.toBeNull()
    expect(await screen.findByRole('button', { name: 'Send again' })).not.toBeNull()
    expect(writes(calls)).toEqual(['POST /api/messages/m2/give-up'])
  })

  it('asks the server again every 30 seconds while a message is sending, so Stop waiting comes without a reload', async () => {
    jest.useFakeTimers({ now: Date.now() })

    const queuedAt = new Date(Date.now() - (5 * 60_000 - 20_000)).toISOString()
    const fixed = thread({
      messages: [
        message({ id: 'm1' }),
        message({
          from: { address: 'hello@acme.dev', name: null },
          id: 'm2',
          queuedAt,
          state: 'queued',
          to: ['sam@lee.co']
        })
      ]
    })
    const calls = serveApi({ thread: () => fixed })
    const reads = () =>
      calls.filter((call) => call.method === 'GET' && call.path === '/api/threads/t1')
        .length
    const settle = () =>
      act(async () => {
        for (let turn = 0; turn < 30; turn += 1) {
          jest.advanceTimersByTime(1)
          await Promise.resolve()
        }
      })

    try {
      renderThread()
      await settle()
      await settle()

      expect(screen.queryByText('Sending…')).not.toBeNull()
      expect(reads()).toEqual(1)

      jest.advanceTimersByTime(31_000)
      await settle()
      await settle()

      expect(reads()).toEqual(2)
      expect(screen.queryByRole('button', { name: 'Stop waiting' })).not.toBeNull()
    } finally {
      jest.useRealTimers()
    }
  })

  it('shows Sending… without a button for a message queued less than 5 minutes ago', async () => {
    serveApi({ thread: () => queuedThread(4, 'queued') })

    renderThread()

    expect(await screen.findByText('Sending…')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Stop waiting' })).toBeNull()
  })

  it('says why a message could not be given up', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: (call) =>
        call.path === '/api/messages/m2/give-up'
          ? jsonResponse(
              {
                message:
                  'This message started sending less than 5 minutes ago. Wait a little, then refresh.'
              },
              409
            )
          : undefined,
      thread: () => queuedThread(6, 'queued')
    })

    renderThread()

    await user.click(await screen.findByRole('button', { name: 'Stop waiting' }))

    expect(
      await screen.findByText(
        'This message started sending less than 5 minutes ago. Wait a little, then refresh.'
      )
    ).not.toBeNull()
  })

  it('shows the reason and a Retry button that posts to retry', async () => {
    const user = userEvent.setup()
    let state: 'failed' | 'sent' = 'failed'

    const calls = serveApi({
      respond: (call) => {
        if (call.path === '/api/messages/m2/retry') {
          state = 'sent'

          return jsonResponse(outgoing({ id: 'm2', state: 'sent' }))
        }

        return undefined
      },
      thread: () => {
        const base = failedThread(false)

        return state === 'failed'
          ? base
          : thread({
              messages: [
                message({ id: 'm1' }),
                message({
                  from: { address: 'hello@acme.dev', name: null },
                  id: 'm2',
                  state: 'sent',
                  text: 'Our answer.'
                })
              ]
            })
      }
    })

    renderThread()

    expect(
      await screen.findByText(
        'The message to sam@lee.co was not sent: the mailbox is full.'
      )
    ).not.toBeNull()

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Our answer.')).not.toBeNull()
    expect(calls.filter((call) => call.method === 'POST')).toEqual([
      { body: null, method: 'POST', path: '/api/messages/m2/retry' }
    ])
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('shows the notice of the API for a failed message instead of its own text', async () => {
    serveApi({
      thread: () =>
        thread({
          messages: [
            message({ id: 'm1' }),
            message({
              failureReason: 'the mailbox is full',
              from: { address: 'hello@acme.dev', name: null },
              id: 'm2',
              notice: 'The message to sam@lee.co was not sent: the mailbox is full. It is saved under Failed.',
              state: 'failed',
              to: ['sam@lee.co']
            })
          ]
        })
    })

    renderThread()

    expect(
      await screen.findByText(
        'The message to sam@lee.co was not sent: the mailbox is full. It is saved under Failed.'
      )
    ).not.toBeNull()
    expect(screen.queryByText(/^The message to sam@lee\.co was not sent: the mailbox is full\.$/)).toBeNull()
  })

  it('shows the message of a retry that fails again', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: (call) =>
        call.path === '/api/messages/m2/retry'
          ? jsonResponse({ message: 'Daily limit reached. Retry tomorrow.' }, 409)
          : undefined,
      thread: () => failedThread(false)
    })

    renderThread()

    await user.click(await screen.findByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Daily limit reached. Retry tomorrow.')).not.toBeNull()
  })

  it('asks before sending again a message that may have been sent', async () => {
    const user = userEvent.setup()
    const calls = serveApi({
      respond: (call) =>
        call.path === '/api/messages/m2/retry'
          ? jsonResponse(outgoing({ id: 'm2', state: 'sent' }))
          : undefined,
      thread: () => failedThread(true)
    })

    renderThread()

    expect(
      await screen.findByText(/We could not confirm that the message to sam@lee\.co was sent/)
    ).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()

    const trigger = screen.getByRole('button', { name: 'Send again' })

    await user.click(trigger)

    const dialog = screen.getByRole('dialog', { name: 'Send again?' })

    expect(
      within(dialog).getByText(
        'This message may already have been sent. Sending again could deliver it twice.'
      )
    ).not.toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).not.toBeNull()
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }))

    // Cancel sends nothing and gives the focus back.
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(writes(calls)).toEqual([])

    await user.click(trigger)
    await user.click(
      within(screen.getByRole('dialog', { name: 'Send again?' })).getByRole('button', {
        name: 'Send again'
      })
    )

    await waitFor(() => {
      expect(calls.filter((call) => call.method === 'POST')).toEqual([
        {
          body: { confirmPossibleDuplicate: true },
          method: 'POST',
          path: '/api/messages/m2/retry'
        }
      ])
    })
  })

  it('shows the confirmation outside the alert, makes the page inert, and keeps the focus somewhere sensible after confirming', async () => {
    const user = userEvent.setup()
    let finish: (response: Response) => void = () => undefined

    const { container } = renderThreadWithContainer({
      respond: (call) =>
        call.path === '/api/messages/m2/retry'
          ? new Promise<Response>((resolve) => {
              finish = resolve
            })
          : undefined,
      thread: () => failedThread(true)
    })

    await user.click(await screen.findByRole('button', { name: 'Send again' }))

    const dialog = screen.getByRole('dialog', { name: 'Send again?' })

    expect(dialog.closest('[role="alert"]')).toBeNull()
    expect(container.hasAttribute('inert')).toEqual(true)

    await user.click(within(dialog).getByRole('button', { name: 'Send again' }))

    expect(container.hasAttribute('inert')).toEqual(false)

    // The button that opened the dialog is disabled while the retry runs.
    expect((await screen.findByRole('article', { name: 'Message from hello@acme.dev' })) === document.activeElement).toEqual(true)

    await act(async () => {
      finish(jsonResponse(outgoing({ id: 'm2', state: 'sent' })))
      await pause(50)
    })
  })

  it('closes the confirmation with Escape and keeps the focus inside while it is open', async () => {
    const user = userEvent.setup()

    serveApi({ thread: () => failedThread(true) })

    renderThread()

    await user.click(await screen.findByRole('button', { name: 'Send again' }))

    const dialog = screen.getByRole('dialog', { name: 'Send again?' })

    await user.tab()
    expect(dialog.contains(document.activeElement)).toEqual(true)
    await user.tab()
    expect(dialog.contains(document.activeElement)).toEqual(true)
    await user.tab()
    expect(dialog.contains(document.activeElement)).toEqual(true)

    await user.keyboard('{Escape}')

    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('Replying', () => {
  it('opens the form with the sender and Re: subject, creates the draft, sends it and shows the message', async () => {
    const user = userEvent.setup()
    let isSent = false

    const calls = serveApi({
      respond: (call) => {
        if (call.method === 'POST' && call.path === '/api/mailboxes/hello@acme.dev/drafts') {
          return jsonResponse(outgoing())
        }

        if (call.method === 'PUT' && call.path === '/api/drafts/d1') {
          return jsonResponse(outgoing())
        }

        if (call.path === '/api/drafts/d1/send') {
          isSent = true

          return jsonResponse(outgoing({ state: 'sent' }))
        }

        return undefined
      },
      thread: () =>
        isSent
          ? thread({
              messages: [
                message(),
                message({
                  from: { address: 'hello@acme.dev', name: null },
                  id: 'd1',
                  state: 'sent',
                  text: 'Thanks!'
                })
              ]
            })
          : thread()
    })

    renderThread()

    const form = await reply(user)

    expect(document.activeElement).toBe(within(form).getByLabelText('Message'))
    expect(within(form).getByText('sam@lee.co')).not.toBeNull()

    await user.click(within(form).getByRole('button', { name: 'Cc, subject' }))

    expect((within(form).getByLabelText('Subject') as HTMLInputElement).value).toEqual(
      'Re: Pricing'
    )

    await user.type(within(form).getByLabelText('Message'), 'Thanks!')
    await user.click(within(form).getByRole('button', { name: 'Send' }))

    expect(await screen.findByText(sentNotice)).not.toBeNull()
    expect(await screen.findAllByText('Thanks!')).toHaveLength(1)
    expect(screen.queryByRole('form', { name: 'New message' })).toBeNull()

    expect(writes(calls)).toEqual([
      'POST /api/mailboxes/hello@acme.dev/drafts',
      'PUT /api/drafts/d1',
      'POST /api/drafts/d1/send'
    ])
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
      attachmentIds: [],
      cc: [],
      replyToMessageId: 'm1',
      subject: 'Re: Pricing',
      text: 'T',
      to: ['sam@lee.co']
    })
    expect(calls.find((call) => call.method === 'PUT')?.body).toEqual({
      attachmentIds: [],
      cc: [],
      replyToMessageId: 'm1',
      subject: 'Re: Pricing',
      text: 'Thanks!',
      to: ['sam@lee.co']
    })
  })

  it('does not double the Re: of a subject', async () => {
    const user = userEvent.setup()

    serveApi({ thread: () => thread({ subject: 'Re: Pricing' }) })

    renderThread()

    const form = await reply(user)

    await user.click(within(form).getByRole('button', { name: 'Cc, subject' }))

    expect((within(form).getByLabelText('Subject') as HTMLInputElement).value).toEqual(
      'Re: Pricing'
    )
  })

  it('fixes the sender to the mailbox of the thread', async () => {
    const user = userEvent.setup()

    serveApi({ thread: () => thread() })

    renderThread()

    const form = await reply(user)
    const from = within(form).getByLabelText('From') as HTMLSelectElement

    expect(from.disabled).toEqual(true)
    expect(from.value).toEqual('hello@acme.dev')
  })

  it('closes the form and shows the failed message when the send fails', async () => {
    const user = userEvent.setup()
    const notice =
      'The message to sam@lee.co was not sent: the mailbox is full. It is saved under Failed. Open it and choose Retry.'
    let isSent = false

    serveApi({
      respond: (call) => {
        if (call.method === 'POST' && call.path.endsWith('/drafts')) {
          return jsonResponse(outgoing())
        }

        if (call.method === 'PUT') {
          return jsonResponse(outgoing())
        }

        if (call.path === '/api/drafts/d1/send') {
          isSent = true

          return jsonResponse(
            outgoing({ failureReason: 'the mailbox is full', notice, state: 'failed' })
          )
        }

        return undefined
      },
      thread: () =>
        isSent
          ? thread({
              messages: [
                message(),
                message({
                  failureReason: 'the mailbox is full',
                  from: { address: 'hello@acme.dev', name: null },
                  id: 'd1',
                  state: 'failed',
                  to: ['sam@lee.co']
                })
              ]
            })
          : thread()
    })

    renderThread()

    const form = await reply(user)

    await user.type(within(form).getByLabelText('Message'), 'Hi')
    await user.click(within(form).getByRole('button', { name: 'Send' }))

    expect(await screen.findByText(notice)).not.toBeNull()
    expect(screen.queryByRole('form', { name: 'New message' })).toBeNull()
    expect(screen.queryByText(sentNotice)).toBeNull()
    expect(screen.getByRole('button', { name: 'Retry' })).not.toBeNull()
  })

  it('opens a draft of the thread for editing and sends it', async () => {
    const user = userEvent.setup()

    const calls = serveApi({
      respond: (call) => {
        if (call.method === 'PUT' && call.path === '/api/drafts/m2') {
          return jsonResponse(outgoing({ id: 'm2' }))
        }

        if (call.path === '/api/drafts/m2/send') {
          return jsonResponse(outgoing({ id: 'm2', state: 'sent' }))
        }

        return undefined
      },
      thread: () =>
        thread({
          messages: [
            message(),
            message({
              from: { address: 'hello@acme.dev', name: null },
              id: 'm2',
              state: 'draft',
              subject: 'Re: Pricing',
              text: 'Half a thought',
              to: ['sam@lee.co']
            })
          ]
        })
    })

    renderThread()

    await user.click(await screen.findByRole('button', { name: 'Edit draft' }))

    const form = screen.getByRole('form', { name: 'New message' })
    const text = within(form).getByLabelText('Message') as HTMLTextAreaElement

    expect(text.value).toEqual('Half a thought')

    await user.type(text, ' and more')
    await user.click(within(form).getByRole('button', { name: 'Send' }))

    expect(await screen.findByText(sentNotice)).not.toBeNull()
    expect(writes(calls)).toEqual(['PUT /api/drafts/m2', 'POST /api/drafts/m2/send'])
    expect(calls.find((call) => call.method === 'PUT')?.body).toEqual({
      attachmentIds: [],
      cc: [],
      subject: 'Re: Pricing',
      text: 'Half a thought and more',
      to: ['sam@lee.co']
    })
  })

  it('shows the message of a draft that someone else sent and closes the form', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: (call) => {
        if (call.method === 'PUT') {
          return jsonResponse({ message: 'This draft was already sent by Ana.' }, 409)
        }

        return undefined
      },
      thread: () =>
        thread({
          messages: [
            message(),
            message({
              id: 'm2',
              state: 'draft',
              text: 'Half a thought',
              to: ['sam@lee.co']
            })
          ]
        })
    })

    renderThread()

    await user.click(await screen.findByRole('button', { name: 'Edit draft' }))
    await user.type(screen.getByLabelText('Message'), 'x')
    await user.click(screen.getByRole('button', { name: 'Send' }))

    expect(await screen.findByText('This draft was already sent by Ana.')).not.toBeNull()
    expect(screen.queryByRole('form', { name: 'New message' })).toBeNull()
  })
})

const ownDraft = (overrides: Parameters<typeof message>[0] = {}) =>
  message({
    from: { address: 'hello@acme.dev', name: null },
    id: 'd1',
    state: 'draft',
    subject: 'Re: Pricing',
    text: 'Thanks',
    to: ['sam@lee.co'],
    ...overrides
  })

describe('The form of a compose session', () => {
  it('does not show the draft of the open reply as a second draft after a refresh', async () => {
    const user = userEvent.setup()
    let hasDraft = false

    const calls = serveApi({
      respond: (call) =>
        call.method === 'GET' ? undefined : jsonResponse(outgoing()),
      thread: () =>
        hasDraft ? thread({ messages: [message(), ownDraft()] }) : thread()
    })

    renderThread()

    const form = await reply(user)

    await user.type(within(form).getByLabelText('Message'), 'Thanks')
    await waitFor(() => {
      expect(writes(calls)).toContain('POST /api/mailboxes/hello@acme.dev/drafts')
    })

    hasDraft = true
    await refocus()
    await pause(100)

    expect(screen.queryByRole('button', { name: 'Edit draft' })).toBeNull()
    expect(
      (screen.getByLabelText('Message') as HTMLTextAreaElement).value
    ).toEqual('Thanks')
  })

  it('keeps the form when its draft disappears from a refresh and shows the API message on save', async () => {
    const user = userEvent.setup()
    let hasDraft = true

    serveApi({
      respond: (call) =>
        call.method === 'PUT'
          ? jsonResponse({ message: 'This draft was already sent by Ana.' }, 409)
          : undefined,
      thread: () =>
        hasDraft
          ? thread({ messages: [message(), ownDraft({ id: 'm2' })] })
          : thread()
    })

    renderThread()

    await user.click(await screen.findByRole('button', { name: 'Edit draft' }))

    hasDraft = false
    await refocus()
    await pause(100)

    const text = screen.getByLabelText('Message') as HTMLTextAreaElement

    expect(text.value).toEqual('Thanks')

    await user.type(text, '!')
    await user.click(screen.getByRole('button', { name: 'Send' }))

    expect(await screen.findByText('This draft was already sent by Ana.')).not.toBeNull()
    expect(screen.queryByRole('form', { name: 'New message' })).toBeNull()
  })

  it('does not lose the text when the last save fails on the way out, and reopens it', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: (call) => {
        if (call.method === 'POST') {
          return jsonResponse(outgoing())
        }

        if (call.method === 'PUT') {
          return jsonResponse({ message: 'The server is busy.' }, 503)
        }

        return undefined
      },
      thread: () => thread()
    })

    renderWithProviders(
      <>
        <AppRoutes />
        <Link to="/hello%40acme.dev/t1">Go to thread</Link>
        <Location />
      </>,
      '/hello@acme.dev/t1'
    )

    const form = await reply(user)

    await user.type(within(form).getByLabelText('Message'), 'Hel')
    await user.type(within(form).getByLabelText('Message'), 'lo')

    // Leaves the thread before the pending save.
    await user.click(screen.getByRole('link', { name: 'Back to list' }))
    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toEqual('/')
    })
    await pause(50)
    await user.click(screen.getByRole('link', { name: 'Go to thread' }))

    expect(
      await screen.findByText('Your last changes could not be saved. The server is busy.')
    ).not.toBeNull()

    await user.click(screen.getByRole('button', { name: 'Reopen draft' }))

    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toEqual(
      'Hello'
    )
    expect(screen.queryByRole('button', { name: 'Reopen draft' })).toBeNull()
  })

  it('shows text that could not be saved as soon as it is stored, while the thread stays open', async () => {
    serveApi({ thread: () => thread() })

    renderThread()

    await screen.findByRole('heading', { name: 'Pricing' })

    expect(screen.queryByRole('button', { name: 'Reopen draft' })).toBeNull()

    act(() => {
      rememberUnsaved('t1', stored())
    })

    expect(
      await screen.findByText('Your last changes could not be saved. The server is busy.')
    ).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Reopen draft' })).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Discard' })).not.toBeNull()
  })

  it('disables Reply and Edit draft while unsaved text is stored, and keeps the text', async () => {
    const user = userEvent.setup()

    serveApi({
      thread: () =>
        thread({ messages: [message(), ownDraft({ id: 'm2' })] })
    })

    renderThread()

    await screen.findByRole('heading', { name: 'Pricing' })
    act(() => {
      rememberUnsaved('t1', stored())
    })

    const replyButton = (await screen.findByRole('button', { name: /^Reply to/ })) as HTMLButtonElement
    const edit = screen.getByRole('button', { name: 'Edit draft' }) as HTMLButtonElement

    expect(replyButton.disabled).toEqual(true)
    expect(edit.disabled).toEqual(true)
    expect(screen.getAllByText('Reopen or discard your unsaved draft first.').length).toBeGreaterThan(0)

    await user.click(replyButton)
    await user.click(edit)

    expect(screen.queryByRole('form', { name: 'New message' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Reopen draft' })).not.toBeNull()
  })

  it('discards stored text, also from sessionStorage', async () => {
    const user = userEvent.setup()

    serveApi({ thread: () => thread() })

    renderThread()

    await screen.findByRole('heading', { name: 'Pricing' })
    act(() => {
      rememberUnsaved('t1', stored())
    })

    expect(window.sessionStorage.getItem('mailbox:unsaved')).toContain('Words that were not saved')

    await user.click(await screen.findByRole('button', { name: 'Discard' }))

    expect(screen.queryByRole('button', { name: 'Reopen draft' })).toBeNull()
    expect(window.sessionStorage.getItem('mailbox:unsaved')).not.toContain('Words that were not saved')
    expect((screen.getByRole('button', { name: /^Reply to/ }) as HTMLButtonElement).disabled).toEqual(false)
  })

  it('reopens text whose draft was sent meanwhile as a new draft', async () => {
    const user = userEvent.setup()

    const calls = serveApi({
      respond: (call) =>
        call.method === 'GET' ? undefined : jsonResponse(outgoing({ id: 'd9' })),
      thread: () => thread()
    })

    renderThread()

    await screen.findByRole('heading', { name: 'Pricing' })
    act(() => {
      rememberUnsaved(
        't1',
        stored({
          draftId: 'm2',
          isConflict: true,
          message: 'This draft was already sent by Ana.'
        })
      )
    })

    await user.click(await screen.findByRole('button', { name: 'Reopen draft' }))

    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toEqual(
      'Words that were not saved'
    )

    await user.type(screen.getByLabelText('Message'), '!')
    await waitFor(() => {
      expect(writes(calls)[0]).toEqual('POST /api/mailboxes/hello@acme.dev/drafts')
    })
    expect(writes(calls)).not.toContain('PUT /api/drafts/m2')
  })

  it('saves reopened text again right away and forgets it when that works', async () => {
    const user = userEvent.setup()

    const calls = serveApi({
      respond: (call) =>
        call.method === 'GET' ? undefined : jsonResponse(outgoing({ id: 'm2' })),
      thread: () => thread()
    })

    renderThread()

    await screen.findByRole('heading', { name: 'Pricing' })
    act(() => {
      rememberUnsaved('t1', stored({ draftId: 'm2' }))
    })

    await user.click(await screen.findByRole('button', { name: 'Reopen draft' }))

    await waitFor(() => {
      expect(writes(calls)).toEqual(['PUT /api/drafts/m2'])
    })
    await waitFor(() => {
      expect(window.sessionStorage.getItem('mailbox:unsaved')).not.toContain(
        'Words that were not saved'
      )
    })
  })

  it('starts a reply as a new draft and does not continue a draft of the thread', async () => {
    const user = userEvent.setup()

    const calls = serveApi({
      respond: (call) =>
        call.method === 'GET' ? undefined : jsonResponse(outgoing({ id: 'd9' })),
      thread: () =>
        thread({
          messages: [message(), ownDraft({ id: 'm2', text: "A colleague's words" })]
        })
    })

    renderThread()

    const form = await reply(user)

    expect((within(form).getByLabelText('Message') as HTMLTextAreaElement).value).toEqual('')

    await user.type(within(form).getByLabelText('Message'), 'Mine')
    await waitFor(() => {
      expect(writes(calls)[0]).toEqual('POST /api/mailboxes/hello@acme.dev/drafts')
    })
    expect(writes(calls)).not.toContain('PUT /api/drafts/m2')
  })

  it('shows a message that took the id of the draft being edited', async () => {
    const user = userEvent.setup()
    let isSent = false

    serveApi({
      respond: (call) =>
        call.method === 'GET' ? undefined : jsonResponse(outgoing({ id: 'd1' })),
      thread: () =>
        isSent
          ? thread({
              messages: [
                message(),
                message({
                  from: { address: 'hello@acme.dev', name: null },
                  id: 'd1',
                  state: 'sent',
                  text: 'Already out'
                })
              ]
            })
          : thread()
    })

    renderThread()

    const form = await reply(user)

    await user.type(within(form).getByLabelText('Message'), 'Hi')
    await waitFor(() => {
      expect((within(form).getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toEqual(false)
    })

    isSent = true
    await refocus()

    expect(screen.getByText('Already out')).not.toBeNull()
  })

  it('shows the draft of an archived mailbox read-only', async () => {
    serveApi({
      me: meWith([{ address: 'hello@acme.dev', state: 'archived', unreadCount: 0 }]),
      thread: () => thread({ messages: [message(), ownDraft({ text: 'Half a thought' })] })
    })

    renderThread()

    expect(
      await screen.findByText(
        'This mailbox is archived. Drafts can be read but not sent.'
      )
    ).not.toBeNull()
    expect(screen.getByText('Half a thought')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit draft' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Reply to/ })).toBeNull()
  })

  it('opens links of an HTML message in a new tab without an opener', async () => {
    serveApi({
      thread: () =>
        thread({
          messages: [message({ html: '<a href="https://acme.dev/pay">Pay</a>' })]
        })
    })

    renderThread()

    const srcdoc = (await screen.findByTitle('Message from Sam Lee')).getAttribute('srcdoc')

    expect(srcdoc).toContain('target="_blank"')
    expect(srcdoc).toContain('rel="noopener noreferrer"')
  })
})

describe('Discarding drafts', () => {
  it('discards an open reply after asking, and closes the form', async () => {
    const user = userEvent.setup()
    const calls = serveApi({
      respond: (call) =>
        call.method === 'DELETE'
          ? new Response(null, { status: 204 })
          : call.method === 'GET'
            ? undefined
            : jsonResponse(outgoing()),
      thread: () => thread()
    })

    renderThread()

    const form = await reply(user)

    await user.type(within(form).getByLabelText('Message'), 'Thanks!')
    await user.click(within(form).getByRole('button', { name: 'Discard' }))
    await user.click(
      within(
        screen.getByRole('dialog', { name: 'Discard this draft?' })
      ).getByRole('button', { name: 'Discard' })
    )

    await waitFor(() => {
      expect(screen.queryByRole('form', { name: 'New message' })).toBeNull()
    })
    expect(writes(calls).at(-1)).toEqual('DELETE /api/drafts/d1')
    expect(writes(calls).filter((call) => call.startsWith('DELETE'))).toHaveLength(1)
  })

  it('discards a draft of the thread from its row after asking', async () => {
    const user = userEvent.setup()
    let isDiscarded = false
    const calls = serveApi({
      respond: (call) => {
        if (call.method === 'DELETE') {
          isDiscarded = true

          return new Response(null, { status: 204 })
        }

        return undefined
      },
      thread: () =>
        thread({
          messages: isDiscarded
            ? [message()]
            : [message(), ownDraft({ id: 'm2', text: 'Half a thought' })]
        })
    })

    renderThread()

    const row = await screen.findByRole('article', { name: 'Draft' })

    await user.click(within(row).getByRole('button', { name: 'Discard' }))

    const dialog = screen.getByRole('dialog', { name: 'Discard this draft?' })

    await user.click(within(dialog).getByRole('button', { name: 'Discard' }))

    await waitFor(() => {
      expect(screen.queryByRole('article', { name: 'Draft' })).toBeNull()
    })
    expect(writes(calls)).toEqual(['DELETE /api/drafts/m2'])
  })

  it('goes back to the mailbox when the discarded draft was the only message', async () => {
    const user = userEvent.setup()
    let isDiscarded = false
    const calls = serveApi({
      respond: (call) => {
        if (call.method === 'DELETE') {
          isDiscarded = true

          return new Response(null, { status: 204 })
        }

        if (isDiscarded && call.path === '/api/threads/t1') {
          return jsonResponse(
            {
              message:
                'This thread no longer exists. Go back to the mailbox and refresh.'
            },
            404
          )
        }

        return undefined
      },
      thread: () =>
        thread({ messages: [ownDraft({ id: 'm2', subject: 'Hello' })] })
    })

    renderThread()

    const row = await screen.findByRole('article', { name: 'Draft' })

    await user.click(within(row).getByRole('button', { name: 'Discard' }))
    await user.click(
      within(
        screen.getByRole('dialog', { name: 'Discard this draft?' })
      ).getByRole('button', { name: 'Discard' })
    )

    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toEqual(
        '/'
      )
    })
    expect(
      calls
        .filter((call) => call.path === '/api/threads/t1')
        .map((call) => call.method)
    ).toEqual(['GET'])
    expect(screen.queryByText(/This thread no longer exists/)).toBeNull()
  })

  it('goes back to the mailbox when the open form discards the only message', async () => {
    const user = userEvent.setup()
    serveApi({
      respond: (call) =>
        call.method === 'DELETE' ? new Response(null, { status: 204 }) : undefined,
      thread: () =>
        thread({ messages: [ownDraft({ id: 'm2', subject: 'Hello' })] })
    })

    renderThread()

    const row = await screen.findByRole('article', { name: 'Draft' })

    await user.click(within(row).getByRole('button', { name: 'Edit draft' }))

    const form = screen.getByRole('form', { name: 'New message' })

    await user.click(within(form).getByRole('button', { name: 'Discard' }))
    await user.click(
      within(
        screen.getByRole('dialog', { name: 'Discard this draft?' })
      ).getByRole('button', { name: 'Discard' })
    )

    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toEqual(
        '/'
      )
    })
  })

  it('shows why a draft could not be discarded', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: (call) =>
        call.method === 'DELETE'
          ? jsonResponse(
              {
                message:
                  'This message was already sent and can no longer be discarded.'
              },
              409
            )
          : undefined,
      thread: () =>
        thread({ messages: [message(), ownDraft({ id: 'm2', text: '' })] })
    })

    renderThread()

    const row = await screen.findByRole('article', { name: 'Draft' })

    // A draft without text or attachments goes without a question.
    await user.click(within(row).getByRole('button', { name: 'Discard' }))

    expect(
      await screen.findByText(
        'This message was already sent and can no longer be discarded.'
      )
    ).not.toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('Archived mailboxes', () => {
  it('shows unsaved text of an archived mailbox read-only so it can be copied, and discards it', async () => {
    const user = userEvent.setup()

    rememberUnsaved('t1', stored({ text: 'Words worth keeping' }))
    serveApi({
      me: meWith([{ address: 'hello@acme.dev', state: 'archived', unreadCount: 0 }]),
      thread: () => thread()
    })

    renderThread()

    const notice = await screen.findByRole('region', { name: 'Unsaved text' })

    expect(within(notice).getByText('Words worth keeping')).not.toBeNull()
    expect(
      within(notice).getByText(
        'hello@acme.dev is archived, so this text cannot be sent. Copy what you need, then discard it.'
      )
    ).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Reopen draft' })).toBeNull()

    await user.click(within(notice).getByRole('button', { name: 'Discard' }))

    expect(screen.queryByRole('region', { name: 'Unsaved text' })).toBeNull()
    expect(screen.queryByText('Words worth keeping')).toBeNull()
  })

  it('keeps an open reply on screen with Send disabled when the mailbox is archived meanwhile', async () => {
    const user = userEvent.setup()
    let isArchived = false

    serveApi({
      me: meWith([{ address: 'hello@acme.dev', state: 'active', unreadCount: 0 }]),
      respond: (call) => {
        if (call.path === '/api/me') {
          return jsonResponse(
            meWith([
              {
                address: 'hello@acme.dev',
                state: isArchived ? 'archived' : 'active',
                unreadCount: 0
              }
            ])
          )
        }

        return undefined
      },
      thread: () => thread()
    })

    renderThread()

    const form = await reply(user)

    isArchived = true
    await refocus()

    await waitFor(() => {
      expect(
        within(form).getByText(
          'hello@acme.dev is archived. Add it back to mail.config.ts and deploy before sending from it.'
        )
      ).not.toBeNull()
    })
    expect(
      (within(form).getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled
    ).toEqual(true)
    expect(
      (within(form).getByLabelText('From') as HTMLSelectElement).selectedOptions[0]
        ?.textContent
    ).toEqual('hello@acme.dev (archived)')
  })
})

describe('Reply-To and sent messages', () => {
  it('replies to the Reply-To address and shows it under Details', async () => {
    const user = userEvent.setup()

    serveApi({
      thread: () =>
        thread({
          messages: [
            message({
              from: { address: 'noreply@forms.example', name: 'Forms' },
              replyTo: ['customer@example.com']
            })
          ]
        })
    })

    renderThread()

    await user.click(await screen.findByRole('button', { name: 'Details' }))

    expect(inMessage().getByText('Reply-To').parentElement?.textContent).toEqual(
      'Reply-Tocustomer@example.com'
    )

    const form = await reply(user)

    expect(within(form).getByText('customer@example.com')).not.toBeNull()
    expect(within(form).queryByText('noreply@forms.example')).toBeNull()
  })

  it('does not show Reply-To when it is the sender', async () => {
    const user = userEvent.setup()

    serveApi({
      thread: () =>
        thread({ messages: [message({ replyTo: ['sam@lee.co'] })] })
    })

    renderThread()

    await user.click(await screen.findByRole('button', { name: 'Details' }))

    expect(screen.queryByText('Reply-To')).toBeNull()
  })

  it('labels a sent message as accepted by Cloudflare', async () => {
    serveApi({
      thread: () =>
        thread({
          messages: [
            message(),
            message({
              from: { address: 'hello@acme.dev', name: null },
              id: 'm2',
              sentAt: '2020-03-01T11:00:00Z',
              state: 'sent',
              text: 'Thanks!'
            })
          ]
        })
    })

    renderThread()

    const label = await screen.findByTitle('Accepted by Cloudflare for delivery')

    expect(label.textContent).toEqual('Sent')
    expect(screen.getAllByTitle('Accepted by Cloudflare for delivery')).toHaveLength(1)
  })
})
