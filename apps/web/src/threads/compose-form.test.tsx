import { afterEach, describe, expect, it, mock } from 'bun:test'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Link, useLocation } from 'react-router'

import type { UploadFile } from '../api/actions'
import { resetReloadState } from '../api/client'
import { AppRoutes } from '../app'
import { jsonResponse, renderWithProviders } from '../test-utils'
import { ComposeForm } from './compose-form'
import { forgetUnsaved, readUnsaved, rememberUnsaved } from './unsaved-drafts'
import {
  meWith,
  outgoing,
  pause,
  serveApi,
  thread,
  writes
} from './test-fixtures'

const originalFetch = globalThis.fetch
const originalReload = window.location.reload
const mebibyte = 1024 * 1024
const sentNotice =
  'Sent. Cloudflare accepted it for delivery. If it bounces, this conversation becomes unread and says so.'

afterEach(async () => {
  // Unmounting can start a last save, which must still reach the mock. A save
  // that fails stores text, so that has to settle before the store is emptied.
  cleanup()
  await pause(30)
  Reflect.set(globalThis, 'fetch', originalFetch)
  Reflect.set(window.location, 'reload', originalReload)
  resetReloadState()
  forgetUnsaved('test')
  forgetUnsaved('compose:hello@acme.dev')
  window.sessionStorage.clear()
})

function Location() {
  return <p data-testid="location">{useLocation().pathname}</p>
}

function renderPage(route = '/hello@acme.dev/compose') {
  return renderWithProviders(
    <>
      <AppRoutes />
      <Location />
    </>,
    route
  )
}

type FormOverrides = Partial<Parameters<typeof ComposeForm>[0]>

function renderForm(overrides: FormOverrides = {}) {
  const events = {
    closed: 0,
    conflicts: [] as string[],
    discarded: 0,
    sent: [] as string[]
  }

  const view = renderWithProviders(
    <ComposeForm
      delayInMilliseconds={20}
      from="hello@acme.dev"
      initialValues={{ cc: [], subject: '', text: '', to: [] }}
      isFromFixed={false}
      mailboxes={['hello@acme.dev', 'billing@acme.dev']}
      onClose={() => {
        events.closed += 1
      }}
      onConflict={(message) => {
        events.conflicts.push(message)
      }}
      onDiscarded={() => {
        events.discarded += 1
      }}
      onSent={(result) => {
        events.sent.push(result.id)
      }}
      recoveryKey="test"
      {...overrides}
    />
  )

  return { events, ...view }
}

function bigFile(name: string, size: number) {
  const file = new File(['x'], name, { type: 'application/octet-stream' })

  Object.defineProperty(file, 'size', { value: size })

  return file
}

describe('Compose page', () => {
  it('lists only the active mailboxes of the reader under From', async () => {
    serveApi({
      me: meWith([
        { address: 'hello@acme.dev', state: 'active', unreadCount: 0 },
        { address: 'billing@acme.dev', state: 'active', unreadCount: 0 },
        { address: 'old@acme.dev', state: 'archived', unreadCount: 0 }
      ])
    })

    renderPage()

    const from = (await screen.findByLabelText('From')) as HTMLSelectElement

    expect([...from.options].map((option) => option.value)).toEqual([
      'hello@acme.dev',
      'billing@acme.dev'
    ])
    expect(from.value).toEqual('hello@acme.dev')
    expect(from.disabled).toEqual(false)
  })

  it('opens recovered text with the mailbox it belongs to, as a new draft after a conflict', async () => {
    const calls = serveApi({
      me: meWith([
        { address: 'hello@acme.dev', state: 'active', unreadCount: 0 },
        { address: 'billing@acme.dev', state: 'active', unreadCount: 0 }
      ]),
      respond: (call) =>
        call.method === 'GET' ? undefined : jsonResponse(outgoing())
    })

    rememberUnsaved('compose:hello@acme.dev', {
      cc: [],
      draftId: 'd7',
      from: 'billing@acme.dev',
      isConflict: true,
      message: 'This draft was already sent.',
      replyToMessageId: undefined,
      subject: 'Invoice',
      text: 'Please find it attached.',
      to: ['sam@lee.co']
    })

    renderPage()

    expect(
      await screen.findByText('Your last changes could not be saved. This draft was already sent.')
    ).not.toBeNull()
    expect(((await screen.findByLabelText('From')) as HTMLSelectElement).value).toEqual(
      'billing@acme.dev'
    )
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toEqual(
      'Please find it attached.'
    )

    await waitFor(() => {
      expect(writes(calls)).toEqual(['POST /api/mailboxes/billing@acme.dev/drafts'])
    })
  })

  it('sends from the first active mailbox when the current one is archived', async () => {
    serveApi({
      me: meWith([
        { address: 'old@acme.dev', state: 'archived', unreadCount: 0 },
        { address: 'hello@acme.dev', state: 'active', unreadCount: 0 }
      ])
    })

    renderPage('/old@acme.dev/compose')

    expect(((await screen.findByLabelText('From')) as HTMLSelectElement).value).toEqual(
      'hello@acme.dev'
    )
  })

  it('shows a message and posts nothing when there is no recipient', async () => {
    const user = userEvent.setup()
    const calls = serveApi()

    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Send' }))

    expect(await screen.findByText('Add at least one recipient before sending.')).not.toBeNull()
    expect(writes(calls)).toEqual([])
  })

  it('turns typed addresses into chips and says which value is not an address', async () => {
    const user = userEvent.setup()

    serveApi()

    renderPage()

    const to = await screen.findByLabelText('To')

    await user.type(to, 'sam,')

    expect(
      screen.getByText('"sam" is not a valid email address. Check it and try again.')
    ).not.toBeNull()
    expect((to as HTMLInputElement).value).toEqual('sam')

    await user.clear(to)
    await user.type(to, 'sam@lee.co{Enter}')

    expect(screen.getByRole('button', { name: 'Remove sam@lee.co from To' })).not.toBeNull()
    expect((to as HTMLInputElement).value).toEqual('')

    await user.type(to, 'ana@lee.co, bo@lee.co')
    await user.tab()

    expect(screen.getByRole('button', { name: 'Remove ana@lee.co from To' })).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Remove bo@lee.co from To' })).not.toBeNull()

    await user.click(screen.getByRole('button', { name: 'Remove ana@lee.co from To' }))

    expect(screen.queryByRole('button', { name: 'Remove ana@lee.co from To' })).toBeNull()
  })

  it('does not send while the address in the input is not valid', async () => {
    const user = userEvent.setup()
    const calls = serveApi()

    renderPage()

    await user.type(await screen.findByLabelText('To'), 'sam')
    await user.click(screen.getByRole('button', { name: 'Send' }))

    expect(
      await screen.findByText('"sam" is not a valid email address. Check it and try again.')
    ).not.toBeNull()
    expect(writes(calls)).toEqual([])
  })

  it('creates the draft, sends it and opens the new thread with a confirmation', async () => {
    const user = userEvent.setup()

    const calls = serveApi({
      respond: (call) => {
        if (call.method === 'POST' && call.path === '/api/mailboxes/hello@acme.dev/drafts') {
          return jsonResponse(outgoing({ threadId: 't9' }))
        }

        if (call.method === 'PUT') {
          return jsonResponse(outgoing({ threadId: 't9' }))
        }

        if (call.path === '/api/drafts/d1/send') {
          return jsonResponse(outgoing({ state: 'sent', threadId: 't9' }))
        }

        return undefined
      },
      thread: () => thread({ id: 't9', subject: 'Hello there' })
    })

    renderPage()

    await user.type(await screen.findByLabelText('To'), 'sam@lee.co{Enter}')
    await user.type(screen.getByLabelText('Subject'), 'Hello there')
    await user.type(screen.getByLabelText('Message'), 'Hi Sam')
    await user.click(screen.getByRole('button', { name: 'Send' }))

    expect(await screen.findByRole('heading', { name: 'Hello there' })).not.toBeNull()
    expect(screen.getByTestId('location').textContent).toEqual('/hello%40acme.dev/t9')
    expect(screen.getByText(sentNotice)).not.toBeNull()
    expect(writes(calls)).toEqual([
      'POST /api/mailboxes/hello@acme.dev/drafts',
      'PUT /api/drafts/d1',
      'POST /api/drafts/d1/send'
    ])
    expect(calls.find((call) => call.method === 'PUT')?.body).toEqual({
      attachmentIds: [],
      cc: [],
      subject: 'Hello there',
      text: 'Hi Sam',
      to: ['sam@lee.co']
    })
  })

  it('disables Send while a send is in flight', async () => {
    const user = userEvent.setup()
    let finish: (response: Response) => void = () => undefined
    let sendCalls = 0

    serveApi({
      respond: (call) => {
        if (call.method === 'POST' && call.path.endsWith('/drafts')) {
          return jsonResponse(outgoing({ threadId: 't9' }))
        }

        if (call.path === '/api/drafts/d1/send') {
          sendCalls += 1

          return new Promise<Response>((resolve) => {
            finish = resolve
          })
        }

        return undefined
      },
      thread: () => thread({ id: 't9' })
    })

    renderPage()

    await user.type(await screen.findByLabelText('To'), 'sam@lee.co{Enter}')

    const send = screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement

    await waitFor(() => {
      expect(send.disabled).toEqual(false)
    })

    await user.click(send)

    await waitFor(() => {
      expect(send.disabled).toEqual(true)
    })
    expect(screen.getByText('Sending…')).not.toBeNull()

    // A second click does nothing.
    await user.click(send)

    finish(jsonResponse(outgoing({ state: 'sent', threadId: 't9' })))

    expect(await screen.findByText(sentNotice)).not.toBeNull()
    expect(sendCalls).toEqual(1)
  })

  it('sends once for a double click and for a held shortcut', async () => {
    const user = userEvent.setup()
    let sendCalls = 0

    serveApi({
      respond: async (call) => {
        if (call.path === '/api/drafts/d1/send') {
          sendCalls += 1
          await pause(50)

          return jsonResponse(outgoing({ state: 'sent', threadId: 't9' }))
        }

        return call.method === 'GET' ? undefined : jsonResponse(outgoing())
      },
      thread: () => thread({ id: 't9' })
    })

    renderPage()

    await user.type(await screen.findByLabelText('To'), 'sam@lee.co{Enter}')
    await user.type(screen.getByLabelText('Message'), 'Hi')
    await user.dblClick(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => {
      expect(sendCalls).toEqual(1)
    })
    await screen.findByText(sentNotice)

    expect(sendCalls).toEqual(1)
  })

  it('does not send twice when the shortcut is held down', async () => {
    const user = userEvent.setup()
    let sendCalls = 0

    serveApi({
      respond: async (call) => {
        if (call.path === '/api/drafts/d1/send') {
          sendCalls += 1
          await pause(50)

          return jsonResponse(outgoing({ state: 'sent', threadId: 't9' }))
        }

        return call.method === 'GET' ? undefined : jsonResponse(outgoing())
      },
      thread: () => thread({ id: 't9' })
    })

    renderPage()

    await user.type(await screen.findByLabelText('To'), 'sam@lee.co{Enter}')
    await user.type(
      screen.getByLabelText('Message'),
      'Hi{Control>}{Enter}{Enter}{Enter}{/Control}'
    )
    await screen.findByText(sentNotice)

    expect(sendCalls).toEqual(1)
  })

  it('sends with Ctrl+Enter', async () => {
    const user = userEvent.setup()

    const calls = serveApi({
      respond: (call) => {
        if (call.method !== 'GET' && !call.path.endsWith('/send')) {
          return jsonResponse(outgoing({ threadId: 't9' }))
        }

        if (call.path === '/api/drafts/d1/send') {
          return jsonResponse(outgoing({ state: 'sent', threadId: 't9' }))
        }

        return undefined
      },
      thread: () => thread({ id: 't9' })
    })

    renderPage()

    await user.type(await screen.findByLabelText('To'), 'sam@lee.co{Enter}')
    await user.type(screen.getByLabelText('Message'), 'Hi{Control>}{Enter}{/Control}')

    await waitFor(() => {
      expect(writes(calls)).toContain('POST /api/drafts/d1/send')
    })
  })

  it('shows the error of a send that is refused and keeps the form', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: (call) => {
        if (call.method === 'POST' && call.path.endsWith('/drafts')) {
          return jsonResponse(outgoing())
        }

        if (call.path === '/api/drafts/d1/send') {
          return jsonResponse(
            { message: 'This message has 62 recipients. The limit is 50. Remove some recipients or send it in two parts.' },
            422
          )
        }

        return undefined
      }
    })

    renderPage()

    await user.type(await screen.findByLabelText('To'), 'sam@lee.co{Enter}')
    await user.click(screen.getByRole('button', { name: 'Send' }))

    expect(
      await screen.findByText(
        'This message has 62 recipients. The limit is 50. Remove some recipients or send it in two parts.'
      )
    ).not.toBeNull()
    expect(screen.getByRole('form', { name: 'New message' })).not.toBeNull()
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toEqual(false)
  })

  it('offers what was typed again when the last save failed on the way out', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: (call) => {
        if (call.method === 'POST') {
          return jsonResponse(outgoing())
        }

        return call.method === 'PUT'
          ? jsonResponse({ message: 'The server is busy.' }, 503)
          : undefined
      }
    })

    renderWithProviders(
      <>
        <AppRoutes />
        <Link to="/hello%40acme.dev/compose">Write again</Link>
        <Location />
      </>,
      '/hello@acme.dev/compose'
    )

    await user.type(await screen.findByLabelText('Subject'), 'H')
    await user.type(screen.getByLabelText('Subject'), 'ello')
    await user.click(screen.getByRole('link', { name: 'Back to list' }))
    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toEqual('/')
    })
    await pause(50)
    await user.click(screen.getByRole('link', { name: 'Write again' }))

    expect(
      await screen.findByText('Your last changes could not be saved. The server is busy.')
    ).not.toBeNull()
    expect((screen.getByLabelText('Subject') as HTMLInputElement).value).toEqual('Hello')
  })

  it('opens the sent thread under the mailbox it was sent from', async () => {
    const user = userEvent.setup()

    serveApi({
      me: meWith([
        { address: 'hello@acme.dev', state: 'active', unreadCount: 0 },
        { address: 'billing@acme.dev', state: 'active', unreadCount: 0 }
      ]),
      respond: (call) => {
        if (call.path === '/api/drafts/d1/send') {
          return jsonResponse(
            outgoing({
              from: { address: 'billing@acme.dev', name: 'Sam' },
              state: 'sent',
              threadId: 't9'
            })
          )
        }

        return call.method === 'GET'
          ? undefined
          : jsonResponse(
              outgoing({ from: { address: 'billing@acme.dev', name: 'Sam' } })
            )
      },
      thread: () => thread({ id: 't9', mailbox: 'billing@acme.dev' })
    })

    renderPage()

    await user.selectOptions(await screen.findByLabelText('From'), 'billing@acme.dev')
    await user.type(screen.getByLabelText('To'), 'sam@lee.co{Enter}')
    await user.type(screen.getByLabelText('Message'), 'Hi')
    await user.click(screen.getByRole('button', { name: 'Send' }))

    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toEqual(
        '/billing%40acme.dev/t9'
      )
    })
  })

  it('discards a draft without text at once and goes back to the list', async () => {
    const user = userEvent.setup()
    const calls = serveApi({
      respond: (call) =>
        call.method === 'DELETE'
          ? new Response(null, { status: 204 })
          : call.method === 'GET'
            ? undefined
            : jsonResponse(outgoing())
    })

    renderPage()

    await user.type(await screen.findByLabelText('To'), 'sam@lee.co{Enter}')
    await waitFor(() => {
      expect(writes(calls)).toEqual(['POST /api/mailboxes/hello@acme.dev/drafts'])
    })
    await user.click(screen.getByRole('button', { name: 'Discard' }))

    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toEqual('/')
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(writes(calls)).toEqual([
      'POST /api/mailboxes/hello@acme.dev/drafts',
      'DELETE /api/drafts/d1'
    ])
  })

  it('asks before discarding a draft with text, and Cancel keeps it', async () => {
    const user = userEvent.setup()
    const calls = serveApi({
      respond: (call) =>
        call.method === 'DELETE'
          ? new Response(null, { status: 204 })
          : call.method === 'GET'
            ? undefined
            : jsonResponse(outgoing())
    })

    renderPage()

    await user.type(await screen.findByLabelText('Message'), 'Hi Sam')
    await user.click(screen.getByRole('button', { name: 'Discard' }))

    const dialog = screen.getByRole('dialog', { name: 'Discard this draft?' })

    expect(
      within(dialog).getByText(
        'It will be deleted for everyone with access to this mailbox.'
      )
    ).not.toBeNull()

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('dialog')).toBeNull()
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toEqual(
      'Hi Sam'
    )

    await user.click(screen.getByRole('button', { name: 'Discard' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Discard' })
    )

    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toEqual('/')
    })
    expect(writes(calls).filter((call) => call.startsWith('DELETE'))).toEqual([
      'DELETE /api/drafts/d1'
    ])
    expect(writes(calls).at(-1)).toEqual('DELETE /api/drafts/d1')
  })

  it('shows unsaved text of an archived mailbox read-only before the form', async () => {
    const user = userEvent.setup()

    rememberUnsaved('compose:hello@acme.dev', {
      cc: [],
      draftId: null,
      from: 'hello@acme.dev',
      isConflict: false,
      message: 'The server is busy.',
      replyToMessageId: undefined,
      subject: 'Invoice',
      text: 'Please find it attached.',
      to: ['sam@lee.co']
    })
    serveApi({
      me: meWith([
        { address: 'hello@acme.dev', state: 'archived', unreadCount: 0 },
        { address: 'billing@acme.dev', state: 'active', unreadCount: 0 }
      ])
    })

    renderPage()

    const notice = await screen.findByRole('region', { name: 'Unsaved text' })

    expect(within(notice).getByText('Please find it attached.')).not.toBeNull()
    expect(screen.queryByRole('form', { name: 'New message' })).toBeNull()

    await user.click(within(notice).getByRole('button', { name: 'Discard' }))

    expect(screen.queryByRole('region', { name: 'Unsaved text' })).toBeNull()
    expect(readUnsaved('compose:hello@acme.dev')).toBeUndefined()
    expect(((await screen.findByLabelText('From')) as HTMLSelectElement).value).toEqual(
      'billing@acme.dev'
    )
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toEqual('')
  })

  it('says Save draft instead of Close once there is something to keep', async () => {
    const user = userEvent.setup()

    serveApi()
    renderPage()

    await user.type(await screen.findByLabelText('Message'), 'Hi')

    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Save draft' })).not.toBeNull()
  })

  it('goes back to the list with Close', async () => {
    const user = userEvent.setup()

    serveApi()

    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Close' }))

    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toEqual('/')
    })
  })
})

describe('ComposeForm saving', () => {
  it('shows Saving… and then Saved', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: async (call) => {
        if (call.method === 'POST') {
          await pause(40)

          return jsonResponse(outgoing())
        }

        return undefined
      }
    })

    renderForm()

    await user.type(screen.getByLabelText('Subject'), 'H')

    expect(await screen.findByText('Saving…')).not.toBeNull()
    expect(await screen.findByText('Saved')).not.toBeNull()
  })

  it('disables Send while the draft is saving', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: async (call) => {
        if (call.method === 'POST') {
          await pause(60)

          return jsonResponse(outgoing())
        }

        return undefined
      }
    })

    renderForm()

    await user.type(screen.getByLabelText('Subject'), 'H')

    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toEqual(true)
    })
    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toEqual(false)
    })
  })

  it('shows why a draft could not be saved', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: () => jsonResponse({ message: 'The subject is too long. Keep it under 1000 characters.' }, 422)
    })

    renderForm()

    await user.type(screen.getByLabelText('Subject'), 'H')

    expect(
      await screen.findByText('Not saved. The subject is too long. Keep it under 1000 characters.')
    ).not.toBeNull()
  })

  it('reports a draft that was sent by someone else', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: (call) =>
        call.method === 'PUT'
          ? jsonResponse({ message: 'This draft was already sent.' }, 409)
          : jsonResponse(outgoing())
    })

    const { events } = renderForm()

    await user.type(screen.getByLabelText('Subject'), 'Hi')

    await waitFor(() => {
      expect(events.conflicts).toEqual(['This draft was already sent.'])
    })
  })

  it('saves what is pending when the form goes away', async () => {
    const user = userEvent.setup()
    const calls = serveApi({ respond: () => jsonResponse(outgoing()) })

    const { unmount } = renderForm({ delayInMilliseconds: 10_000 })

    await user.type(screen.getByLabelText('Subject'), 'H')
    await waitFor(() => {
      expect(writes(calls)).toEqual(['POST /api/mailboxes/hello@acme.dev/drafts'])
    })

    await user.type(screen.getByLabelText('Subject'), 'ello')
    unmount()

    await waitFor(() => {
      expect(writes(calls)).toEqual([
        'POST /api/mailboxes/hello@acme.dev/drafts',
        'PUT /api/drafts/d1'
      ])
    })
    expect(calls.find((call) => call.method === 'PUT')?.body).toEqual({
      attachmentIds: [],
      cc: [],
      subject: 'Hello',
      text: '',
      to: []
    })
  })

  it('keeps an address that was typed but not confirmed when the form goes away', async () => {
    const user = userEvent.setup()
    const calls = serveApi({ respond: () => jsonResponse(outgoing()) })

    const { unmount } = renderForm({ delayInMilliseconds: 10_000 })

    await user.type(screen.getByLabelText('To'), 'sam@lee.co')
    unmount()

    await waitFor(() => {
      expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
        attachmentIds: [],
        cc: [],
        subject: '',
        text: '',
        to: ['sam@lee.co']
      })
    })
  })

  it('locks From once the draft exists', async () => {
    const user = userEvent.setup()

    serveApi({ respond: () => jsonResponse(outgoing()) })

    renderForm()

    expect((screen.getByLabelText('From') as HTMLSelectElement).disabled).toEqual(false)

    await user.selectOptions(screen.getByLabelText('From'), 'billing@acme.dev')
    await user.type(screen.getByLabelText('Subject'), 'H')

    await waitFor(() => {
      expect((screen.getByLabelText('From') as HTMLSelectElement).disabled).toEqual(true)
    })

    // The locked field still shows the mailbox the draft is in.
    expect((screen.getByLabelText('From') as HTMLSelectElement).value).toEqual(
      'billing@acme.dev'
    )
  })

  it('keeps showing a From mailbox that is archived and does not send from it', async () => {
    renderForm({ mailboxes: ['billing@acme.dev'] })

    const from = screen.getByLabelText('From') as HTMLSelectElement

    expect(from.value).toEqual('hello@acme.dev')
    expect(from.selectedOptions[0]?.textContent).toEqual('hello@acme.dev (archived)')
    expect(
      (screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled
    ).toEqual(true)
    expect(
      screen.getByText(
        'hello@acme.dev is archived. Add it back to mail.config.ts and deploy before sending from it.'
      )
    ).not.toBeNull()
  })

  it('creates the draft in the mailbox that From shows', async () => {
    const user = userEvent.setup()
    const calls = serveApi({ respond: () => jsonResponse(outgoing()) })

    renderForm()

    await user.selectOptions(screen.getByLabelText('From'), 'billing@acme.dev')
    await user.type(screen.getByLabelText('Subject'), 'H')

    await waitFor(() => {
      expect(writes(calls)).toEqual(['POST /api/mailboxes/billing@acme.dev/drafts'])
    })
  })
})

describe('ComposeForm and an expired session', () => {
  it('keeps the text and does not ask to stay when the session makes the page reload', async () => {
    const user = userEvent.setup()
    const reload = mock(() => {})

    Reflect.set(window.location, 'reload', reload)

    serveApi({
      respond: (call) => {
        if (call.method === 'POST') {
          return jsonResponse(outgoing())
        }

        return call.method === 'PUT' ? jsonResponse({}, 401) : undefined
      }
    })

    renderForm({ delayInMilliseconds: 20 })

    await user.type(screen.getByLabelText('Subject'), 'H')
    await user.type(screen.getByLabelText('Subject'), 'ello')

    await waitFor(() => {
      expect(reload).toHaveBeenCalledTimes(1)
    })

    expect(window.sessionStorage.getItem('mailbox:unsaved')).toContain('Hello')

    const leaving = new Event('beforeunload', { cancelable: true })

    window.dispatchEvent(leaving)

    expect(leaving.defaultPrevented).toEqual(false)
  })

  it('still asks to stay when there are unsaved changes and the page is not reloading for the session', async () => {
    const user = userEvent.setup()

    serveApi({ respond: () => jsonResponse(outgoing()) })

    renderForm({ delayInMilliseconds: 10_000 })

    await user.type(screen.getByLabelText('Subject'), 'H')
    await waitFor(() => {
      expect(screen.getByText('Saved')).not.toBeNull()
    })
    await user.type(screen.getByLabelText('Subject'), 'ello')

    const leaving = new Event('beforeunload', { cancelable: true })

    // The prompt also starts a save, which updates the form.
    await act(async () => {
      window.dispatchEvent(leaving)
      await pause(30)
    })

    expect(leaving.defaultPrevented).toEqual(true)
  })

  it('forgets stored text once a save works', async () => {
    const user = userEvent.setup()

    rememberUnsaved('test', {
      cc: [],
      draftId: null,
      from: 'hello@acme.dev',
      isConflict: false,
      message: 'The server is busy.',
      replyToMessageId: undefined,
      subject: 'Old',
      text: 'Old words',
      to: []
    })
    serveApi({ respond: () => jsonResponse(outgoing()) })

    renderForm()

    await user.type(screen.getByLabelText('Subject'), 'H')
    await screen.findByText('Saved')

    expect(readUnsaved('test')).toBeUndefined()
  })

  it('keeps the mailbox and the conflict with the text when the last save fails on the way out', async () => {
    const user = userEvent.setup()

    serveApi({
      respond: (call) =>
        call.method === 'PUT'
          ? jsonResponse({ message: 'This draft was already sent.' }, 409)
          : jsonResponse(outgoing())
    })

    const { unmount } = renderForm({ delayInMilliseconds: 10_000 })

    await user.selectOptions(screen.getByLabelText('From'), 'billing@acme.dev')
    await user.type(screen.getByLabelText('Subject'), 'H')
    await screen.findByText('Saved')
    await user.type(screen.getByLabelText('Subject'), 'i')
    unmount()

    await waitFor(() => {
      expect(readUnsaved('test')).toMatchObject({
        draftId: 'd1',
        from: 'billing@acme.dev',
        isConflict: true,
        message: 'This draft was already sent.',
        subject: 'Hi'
      })
    })
  })

  it('saves a recovered draft again without waiting for a change', async () => {
    const calls = serveApi({ respond: () => jsonResponse(outgoing()) })

    renderForm({
      delayInMilliseconds: 20,
      draftId: 'd1',
      initialValues: { cc: [], subject: 'Back', text: 'Recovered', to: [] },
      isRecovered: true
    })

    await waitFor(() => {
      expect(calls.find((call) => call.method === 'PUT')?.body).toMatchObject({
        subject: 'Back',
        text: 'Recovered'
      })
    })
  })
})

describe('ComposeForm attachments', () => {
  const uploaded: UploadFile = (_address, file) =>
    Promise.resolve({ id: `id-${file.name}` })

  it('shows the 25 MiB message for a file that is too large and uploads nothing', async () => {
    const user = userEvent.setup()
    let uploads = 0

    serveApi()

    renderForm({
      uploadFile: () => {
        uploads += 1

        return Promise.resolve({ id: 'x' })
      }
    })

    await user.upload(
      screen.getByLabelText('Attach files'),
      bigFile('movie.mov', 31 * mebibyte)
    )

    // Base64 makes 31 MiB of file about 41.3 MiB to send.
    expect(
      screen.getByText(
        'This message is 42 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'
      )
    ).not.toBeNull()
    expect(uploads).toEqual(0)
    expect(screen.queryByRole('list', { name: 'Attached files' })).toBeNull()
  })

  it('counts the files already attached towards the limit', async () => {
    const user = userEvent.setup()

    serveApi({ respond: () => jsonResponse(outgoing()) })

    renderForm({ uploadFile: uploaded })

    await user.upload(
      screen.getByLabelText('Attach files'),
      bigFile('one.bin', 15 * mebibyte)
    )
    await user.upload(
      screen.getByLabelText('Attach files'),
      bigFile('two.bin', 15 * mebibyte)
    )

    expect(
      screen.getByText(
        'This message is 40 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'
      )
    ).not.toBeNull()
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
  })

  it('takes files up to 25 MiB as sent, base64 included, and no byte more', async () => {
    const user = userEvent.setup()
    const largest = (25 * mebibyte * 3) / 4

    serveApi({ respond: () => jsonResponse(outgoing()) })

    renderForm({ uploadFile: uploaded })

    await user.upload(
      screen.getByLabelText('Attach files'),
      bigFile('over.bin', largest + 1)
    )

    expect(
      screen.getByText(
        'This message is 26 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'
      )
    ).not.toBeNull()

    await user.upload(
      screen.getByLabelText('Attach files'),
      bigFile('exact.bin', largest)
    )

    expect(screen.queryByText(/The limit is 25 MiB/)).toBeNull()
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
  })

  it('uploads on selection with progress, adds the file to the draft and can remove it', async () => {
    const user = userEvent.setup()
    let finish: (value: { id: string }) => void = () => undefined
    let report: (fraction: number) => void = () => undefined
    let uploadedTo = ''

    const calls = serveApi({ respond: () => jsonResponse(outgoing()) })

    renderForm({
      uploadFile: (address, _file, onProgress) => {
        uploadedTo = address
        report = onProgress

        return new Promise((resolve) => {
          finish = resolve
        })
      }
    })

    await user.upload(
      screen.getByLabelText('Attach files'),
      new File(['hello'], 'report.pdf', { type: 'application/pdf' })
    )

    expect(uploadedTo).toEqual('hello@acme.dev')
    expect(screen.getByRole('progressbar', { name: 'Uploading report.pdf' })).not.toBeNull()
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toEqual(true)

    act(() => {
      report(0.5)
    })

    await waitFor(() => {
      expect(
        screen.getByRole('progressbar', { name: 'Uploading report.pdf' }).getAttribute('value')
      ).toEqual('0.5')
    })

    finish({ id: 'a1' })

    await waitFor(() => {
      expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
        attachmentIds: ['a1'],
        cc: [],
        subject: '',
        text: '',
        to: []
      })
    })
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect((screen.getByLabelText('From') as HTMLSelectElement).disabled).toEqual(true)

    await user.click(screen.getByRole('button', { name: 'Remove report.pdf' }))

    expect(screen.queryByText('report.pdf')).toBeNull()
  })

  it('shows why an upload failed and lets the person remove the file', async () => {
    const user = userEvent.setup()

    serveApi()

    renderForm({
      uploadFile: () =>
        Promise.reject(new Error('This message is 31 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'))
    })

    await user.upload(
      screen.getByLabelText('Attach files'),
      new File(['hello'], 'report.pdf')
    )

    const list = await screen.findByRole('list', { name: 'Attached files' })

    expect(
      within(list).getByText(
        'This message is 31 MiB. The limit is 25 MiB. Remove an attachment or share a link instead.'
      )
    ).not.toBeNull()

    await user.click(screen.getByRole('button', { name: 'Remove report.pdf' }))

    expect(screen.queryByRole('list', { name: 'Attached files' })).toBeNull()
  })

  it('uploads files that are dropped on the form', async () => {
    const uploads: string[] = []

    serveApi({ respond: () => jsonResponse(outgoing()) })

    renderForm({
      uploadFile: (_address, file) => {
        uploads.push(file.name)

        return Promise.resolve({ id: 'a1' })
      }
    })

    const zone = screen.getByRole('form', { name: 'New message' })

    const file = new File(['hello'], 'dropped.txt', { type: 'text/plain' })

    const drop = Object.assign(
      new Event('drop', { bubbles: true, cancelable: true }),
      { dataTransfer: { files: [file] } }
    )

    act(() => {
      zone.dispatchEvent(drop)
    })

    await waitFor(() => {
      expect(uploads).toEqual(['dropped.txt'])
    })
  })

  it('aborts an upload that is removed, and adds no attachment', async () => {
    const user = userEvent.setup()
    let finish: (value: { id: string }) => void = () => undefined
    let signal: AbortSignal | undefined

    const calls = serveApi({ respond: () => jsonResponse(outgoing()) })

    renderForm({
      uploadFile: (_address, _file, _onProgress, uploadSignal) => {
        signal = uploadSignal

        return new Promise((resolve) => {
          finish = resolve
        })
      }
    })

    await user.upload(screen.getByLabelText('Attach files'), new File(['hello'], 'report.pdf'))
    await user.click(screen.getByRole('button', { name: 'Remove report.pdf' }))

    expect(signal?.aborted).toEqual(true)

    finish({ id: 'a1' })
    await pause(80)

    expect(screen.queryByText('report.pdf')).toBeNull()
    expect(writes(calls)).toEqual([])
  })

  it('aborts an upload when the form goes away and creates no draft afterwards', async () => {
    const user = userEvent.setup()
    let finish: (value: { id: string }) => void = () => undefined
    let signal: AbortSignal | undefined

    const calls = serveApi({ respond: () => jsonResponse(outgoing()) })

    const { unmount } = renderForm({
      uploadFile: (_address, _file, _onProgress, uploadSignal) => {
        signal = uploadSignal

        return new Promise((resolve) => {
          finish = resolve
        })
      }
    })

    await user.upload(screen.getByLabelText('Attach files'), new File(['hello'], 'report.pdf'))
    unmount()

    expect(signal?.aborted).toEqual(true)

    finish({ id: 'a1' })
    await pause(80)

    expect(writes(calls)).toEqual([])
  })

  it('does not count an upload that failed towards the limit', async () => {
    const user = userEvent.setup()
    let attempt = 0

    serveApi({ respond: () => jsonResponse(outgoing()) })

    renderForm({
      uploadFile: () => {
        attempt += 1

        return attempt === 1
          ? Promise.reject(new Error('The upload took too long. Try again.'))
          : Promise.resolve({ id: 'a2' })
      }
    })

    await user.upload(screen.getByLabelText('Attach files'), bigFile('one.bin', 15 * mebibyte))
    await screen.findByText('The upload took too long. Try again.')
    await user.upload(screen.getByLabelText('Attach files'), bigFile('two.bin', 15 * mebibyte))

    expect(screen.queryByText(/The limit is 25 MiB/)).toBeNull()
    expect(attempt).toEqual(2)
  })

  it('shows sizes in the same units as the limit message', async () => {
    const user = userEvent.setup()

    serveApi({ respond: () => jsonResponse(outgoing()) })

    renderForm({ uploadFile: uploaded })

    await user.upload(screen.getByLabelText('Attach files'), bigFile('two.bin', 3 * mebibyte))

    expect(await screen.findByText('3 MiB')).not.toBeNull()
  })
})
